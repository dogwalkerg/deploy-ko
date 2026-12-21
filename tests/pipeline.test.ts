import { describe, expect, it, vi } from "vitest";
import { DeployError, CF_ANALYTICS_ENGINE_NOT_ENABLED } from "../src/types";
import { hashArtifactContents } from "../src/core/stage-artifact";
import { advanceRun, createRun, retryRun, HEALTH_ATTEMPTS, type PipelineClient, type PipelineRun } from "../src/core/pipeline";
import { planFreshInstall, generatePassword } from "../src/core/install-plan";
import type { ReleaseArtifact } from "../src/core/public-release";
import { accountOverview } from "../src/core/overview";
import { reviewDecision, type ReviewForm } from "../src/client/steps";
import type { WorkerBinding, WorkerVersion, WorkerVersionUpload } from "../src/providers/cloudflare/client";

const accountId = "a".repeat(32);
const sourceSha = "d".repeat(40);
const encoder = new TextEncoder();

async function sha256(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

async function release(migrationCount = 5): Promise<ReleaseArtifact> {
  const module = encoder.encode("export default {}");
  const asset = encoder.encode("<html></html>");
  const pack = {
    pinnedSha: sourceSha,
    config: {
      name: "insightflare", mainModule: "index.js", compatibilityDate: "2026-03-01",
      compatibilityFlags: ["nodejs_compat"], observedBuildVariables: [], cronTriggers: ["*/30 * * * *"],
      migrations: [{ tag: "v1", new_sqlite_classes: ["IngestDurableObject"] }]
    },
    modules: [{ name: "index.js", contentType: "application/javascript+module", content: module }],
    assets: [{ path: "index.html", contentType: "text/html", content: asset }],
    summary: { sourceSha, digest: "", moduleCount: 1, moduleBytes: module.length, assetCount: 1, assetBytes: asset.length, migrationTags: ["v1"] }
  };
  pack.summary.digest = await hashArtifactContents(pack);
  const migrations = await Promise.all(Array.from({ length: migrationCount }, async (_, i) => {
    const sql = `CREATE TABLE t${i} (id TEXT);`;
    return { name: `000${i + 1}_t${i}.sql`, sql, sha256: await sha256(sql) };
  }));
  return {
    release: { sha: sourceSha, tag: "nightly", artifactDigest: pack.summary.digest,
      archiveAsset: { name: "x.tar.gz", size: 1, digest: "sha256:" + "b".repeat(64), browser_download_url: "https://github.com/RavelloH/InsightFlare" } },
    artifact: pack, migrations,
    manifest: {
      schemaVersion: 1, source: { repository: "RavelloH/InsightFlare", sha: sourceSha }, artifactDigest: pack.summary.digest,
      config: {
        mainModule: "index.js", compatibilityDate: "2026-03-01", compatibilityFlags: ["nodejs_compat"],
        doMigrations: [{ tag: "v1", new_sqlite_classes: ["IngestDurableObject"] }],
        bindings: {
          durableObjects: [{ name: "INGEST_DO", className: "IngestDurableObject" }], d1: ["DB"], kv: ["SITE_SETTINGS_KV"],
          analyticsEngine: [{ binding: "REQUEST_ANALYTICS", dataset: "insightflare_request_events" }]
        },
        vars: { SESSION_WINDOW_MINUTES: "30" }, crons: ["*/30 * * * *"]
      },
      totals: { modules: 1, assets: 1, migrations: migrations.length, bytes: 0 },
      files: migrations.map(m => ({ path: "migrations/" + m.name, sha256: m.sha256, size: encoder.encode(m.sql).length }))
    }
  };
}

/** In-memory Cloudflare account for the install path. */
function fakeAccount(options: { domainConflict?: boolean; analyticsEngineEnabled?: boolean; subdomain?: string | null; tokenPermission?: boolean; existingDb?: "empty" | "data" | "abandoned" } = {}) {
  const databases: Array<{ uuid: string; name: string; applied: string[] | null; extraTables: string[]; hasUsers?: boolean }> = [];
  if (options.existingDb) {
    databases.push({ uuid: "11111111-2222-4333-8444-555555555555", name: "insightflare",
      applied: options.existingDb === "empty" ? null : ["0001_t0.sql"],
      extraTables: options.existingDb === "empty" ? [] : ["users"], hasUsers: options.existingDb === "data" });
  }
  const namespaces: Array<{ id: string; title: string }> = [];
  const workers = new Map<string, WorkerBinding[]>();
  const secrets = new Map<string, string>();
  const domains: string[] = [];
  const calls: string[] = [];
  let uploadFailures = 0;
  const client = {
    requireAccount: vi.fn(async () => ({ id: accountId, name: "Test" })),
    workerNames: vi.fn(async () => [...workers.keys()]),
    workerExists: vi.fn(async (_a: string, name: string) => workers.has(name)),
    workerDomains: vi.fn(async () => domains.map(hostname => ({ hostname, zoneId: "z".repeat(32), zoneName: "example.com" }))),
    attachWorkerDomain: vi.fn(async (_a: string, _s: string, _z: string, hostname: string) => {
      if (options.domainConflict) throw new DeployError("UPSTREAM_UNAVAILABLE", "Cloudflare request failed (HTTP 409, code 100117).", 502, 100117);
      domains.push(hostname);
    }),
    zones: vi.fn(async () => [{ id: "f".repeat(32), name: "example.com" }]),
    settings: vi.fn(async (_a: string, name: string) => workers.get(name) ?? []),
    d1Databases: vi.fn(async () => databases.map(({ uuid, name }) => ({ uuid, name }))),
    d1MigrationSnapshot: vi.fn(async (_a: string, id: string) => {
      const db = databases.find(item => item.uuid === id)!;
      return { accountId, databaseId: id, bookmark: "",
        tableNames: [...(db.applied ? ["d1_migrations"] : []), ...db.extraTables], appliedNames: db.applied ? [...db.applied] : null };
    }),
    d1SeedInstance: vi.fn(async () => {}),
    d1TableHasRows: vi.fn(async (_a: string, id: string) => Boolean(databases.find(item => item.uuid === id)?.hasUsers)),
    d1InitializeDatabase: vi.fn(async () => { throw new Error("Unexpected database initialization"); }),
    d1ApplyVerifiedMigration: vi.fn(async (_a: string, id: string, migration: { name: string }) => {
      const db = databases.find(item => item.uuid === id)!;
      db.applied = [...(db.applied ?? []), migration.name];
      calls.push("migrate:" + migration.name);
    }),
    createD1Database: vi.fn(async (_a: string, name: string) => {
      const uuid = "8a6f8ac3-8972-4f25-80d1-40ce170a1da9";
      databases.push({ uuid, name, applied: null, extraTables: [] });
      calls.push("createD1");
      return { uuid, name };
    }),
    kvNamespaces: vi.fn(async () => [...namespaces]),
    createKvNamespace: vi.fn(async (_a: string, title: string) => {
      const ns = { id: "c".repeat(32), title };
      namespaces.push(ns);
      calls.push("createKv");
      return ns;
    }),
    uploadWorkerAssets: vi.fn(async () => "jwt"),
    uploadNewWorkerScript: vi.fn(async (_a: string, name: string, input: { bindings: Array<Record<string, unknown>> }) => {
      if (uploadFailures-- > 0) throw new DeployError("UPSTREAM_UNAVAILABLE", "transient", 502);
      if (!options.analyticsEngineEnabled && input.bindings.some(b => b.type === "analytics_engine")) {
        throw new DeployError("UPSTREAM_UNAVAILABLE", "ae", 403, CF_ANALYTICS_ENGINE_NOT_ENABLED);
      }
      workers.set(name, input.bindings.map(b => ({
        name: String(b.name), type: String(b.type),
        ...(b.type === "d1" ? { database_id: String(b.id) } : {}),
        ...(b.type === "kv_namespace" ? { namespace_id: String(b.namespace_id) } : {}),
        ...(b.class_name ? { class_name: String(b.class_name) } : {}),
        ...(b.dataset ? { dataset: String(b.dataset) } : {}),
        ...(b.type === "plain_text" ? { text: String(b.text) } : {})
      })));
      calls.push("upload:" + input.bindings.filter(b => b.type === "analytics_engine").length);
      return { id: name };
    }),
    putWorkerSchedules: vi.fn(async (_a: string, _n: string, crons: string[]) => { calls.push("crons:" + crons.join(",")); }),
    workersSubdomain: vi.fn(async () => options.subdomain === undefined ? "acme" : options.subdomain),
    enableWorkerSubdomain: vi.fn(async () => { calls.push("workers.dev"); }),
    putWorkerSecret: vi.fn(async (_a: string, _n: string, name: string, text: string) => { secrets.set(name, text); }),
    accountTokenPermissionGroups: vi.fn(async () => options.tokenPermission === false ? [] : [{ id: "e".repeat(32), name: "Account Analytics Read" }]),
    createAccountToken: vi.fn(async () => ({ id: "token-1", value: "ae-token" })),
    workerInfo: vi.fn(), workerDeployments: vi.fn(), workerVersionDetails: vi.fn(), workerVersions: vi.fn(),
    uploadWorkerVersion: vi.fn(), createWorkerDeployment: vi.fn()
  };
  return {
    client: client as unknown as PipelineClient & typeof client, calls, secrets, workers,
    failNextUploads(n: number) { uploadFailures = n; }
  };
}

async function runToEnd(run: PipelineRun, deps: Parameters<typeof advanceRun>[1], limit = 40): Promise<PipelineRun> {
  let current = run;
  for (let i = 0; i < limit && current.phase === "running"; i++) current = await advanceRun(current, deps);
  return current;
}

function deps(client: PipelineClient, artifact: ReleaseArtifact, healthy = true) {
  return {
    client,
    loadRelease: vi.fn(async () => artifact),
    adminPassword: async () => "Admin-Password-123",
    checkHealth: vi.fn(async () => healthy),
    now: () => 1_000,
    retryDelayMs: 0
  };
}

function installRun(artifact: ReleaseArtifact) {
  return createRun({ id: "run-1", intent: "install", accountId, sourceSha, artifactDigest: artifact.manifest.artifactDigest, legacyAdoptionApproved: false, now: 0 });
}

describe("one-click installation", () => {
  it("provisions every resource, migrates in batches and finishes healthy", async () => {
    const artifact = await release(5);
    const account = fakeAccount({ analyticsEngineEnabled: true });
    const done = await runToEnd(installRun(artifact), deps(account.client, artifact));

    expect(done.phase).toBe("succeeded");
    expect(done.steps.every(step => step.attempts! >= 1 && step.executionMs === 0)).toBe(true);
    expect(done.steps.map(step => [step.id, step.status])).toEqual([
      ["verify", "done"], ["database", "done"], ["kv", "done"], ["migrate", "done"], ["worker", "done"],
      ["schedules", "done"], ["subdomain", "done"], ["domain", "skipped"], ["analytics", "done"], ["health", "done"]
    ]);
    expect(account.calls.filter(call => call.startsWith("migrate:"))).toHaveLength(5);
    expect(done.state).toMatchObject({ analyticsEngine: "enabled", workerUrl: "https://insightflare.acme.workers.dev", migrationsApplied: 5, migrationsTotal: 5 });
    expect(account.calls).toContain("upload:1");
    expect(account.calls).toContain("crons:*/30 * * * *");
    expect(account.secrets.get("INSIGHTFLARE_AE_API_TOKEN")).toBe("ae-token");
    const bindings = account.workers.get("insightflare")!;
    expect(bindings.find(b => b.name === "INSIGHTFLARE_DEPLOYMENT_SHA")?.text).toBe(sourceSha);
    expect(bindings.find(b => b.name === "INSIGHTFLARE_AE_ACCOUNT_ID")?.text).toBe(accountId);
    // Stored run never contains generated secrets.
    expect(JSON.stringify(done)).not.toContain("Admin-Password-123");
  });

  it("installs without Analytics Engine bindings when the account has not enabled it", async () => {
    const artifact = await release(1);
    const account = fakeAccount({ analyticsEngineEnabled: false });
    const done = await runToEnd(installRun(artifact), deps(account.client, artifact));

    expect(done.phase).toBe("succeeded");
    expect(done.steps.find(step => step.id === "worker")).toMatchObject({ status: "warning", note: { code: "AE_NOT_ENABLED" } });
    expect(done.steps.find(step => step.id === "analytics")?.status).toBe("skipped");
    const bindings = account.workers.get("insightflare")!;
    expect(bindings.some(b => b.type === "analytics_engine")).toBe(false);
    expect(bindings.find(b => b.name === "INSIGHTFLARE_ANALYTICS_ENGINE_DISABLED")?.text).toBe("1");
  });

  it("keeps going when the reader token cannot be created and asks for manual setup", async () => {
    const artifact = await release(1);
    const account = fakeAccount({ analyticsEngineEnabled: true, tokenPermission: false });
    const done = await runToEnd(installRun(artifact), deps(account.client, artifact));
    expect(done.phase).toBe("succeeded");
    expect(done.steps.find(step => step.id === "analytics")).toMatchObject({ status: "warning", note: { code: "AE_READER_MANUAL" } });
  });

  it("records a failure and resumes from the failed step without recreating resources", async () => {
    const artifact = await release(2);
    const account = fakeAccount({ analyticsEngineEnabled: true });
    account.failNextUploads(1);
    const d = deps(account.client, artifact);
    const failed = await runToEnd(installRun(artifact), d);
    expect(failed.phase).toBe("failed");
    expect(failed.failure?.step).toBe("worker");
    expect(failed.steps.find(step => step.id === "worker")?.attempts).toBe(1);

    const done = await runToEnd(retryRun(failed, 2_000), d);
    expect(done.phase).toBe("succeeded");
    expect(done.steps.find(step => step.id === "worker")?.attempts).toBe(2);
    expect(account.calls.filter(call => call === "createD1" || call === "createKv")).toEqual(["createD1", "createKv"]);
  });

  it("adopts an empty database but refuses one that already holds data", async () => {
    const artifact = await release(1);
    const empty = fakeAccount({ analyticsEngineEnabled: true, existingDb: "empty" });
    const adopted = await runToEnd(installRun(artifact), deps(empty.client, artifact));
    expect(adopted.phase).toBe("succeeded");
    expect(adopted.steps.find(step => step.id === "database")?.note?.code).toBe("REUSED");
    expect(empty.calls).not.toContain("createD1");

    // Migrated by an install that never finished (no user yet): continue with it.
    const abandoned = fakeAccount({ analyticsEngineEnabled: true, existingDb: "abandoned" });
    const resumed = await runToEnd(installRun(artifact), deps(abandoned.client, artifact));
    expect(resumed.phase).toBe("succeeded");
    expect(abandoned.calls).not.toContain("createD1");

    const taken = fakeAccount({ analyticsEngineEnabled: true, existingDb: "data" });
    const refused = await runToEnd(installRun(artifact), deps(taken.client, artifact));
    expect(refused.phase).toBe("failed");
    expect(refused.failure).toMatchObject({ step: "verify", code: "UNAVAILABLE" });
  });

  it("finishes with a warning when the account has no workers.dev subdomain", async () => {
    const artifact = await release(1);
    const account = fakeAccount({ analyticsEngineEnabled: true, subdomain: null });
    const done = await runToEnd(installRun(artifact), deps(account.client, artifact));
    expect(done.phase).toBe("succeeded");
    expect(done.steps.find(step => step.id === "subdomain")).toMatchObject({ status: "warning", note: { code: "WORKERS_DEV_MISSING" } });
    expect(done.steps.find(step => step.id === "health")?.status).toBe("skipped");
  });

  it("retries the health check before reporting a propagation warning", async () => {
    const artifact = await release(1);
    const account = fakeAccount({ analyticsEngineEnabled: true });
    const d = deps(account.client, artifact, false);
    const done = await runToEnd(installRun(artifact), d);
    expect(done.phase).toBe("succeeded");
    expect(d.checkHealth).toHaveBeenCalledTimes(HEALTH_ATTEMPTS);
    expect(done.steps.find(step => step.id === "health")).toMatchObject({ status: "warning", note: { code: "HEALTH_TIMEOUT" } });
  });
});

describe("one-click update", () => {
  it("short-circuits when the installation already runs the reviewed commit", async () => {
    const artifact = await release(1);
    const account = fakeAccount();
    account.workers.set("insightflare", [
      { name: "DB", type: "d1" }, { name: "SITE_SETTINGS_KV", type: "kv_namespace" },
      { name: "INGEST_DO", type: "durable_object_namespace", class_name: "IngestDurableObject" },
      { name: "INSIGHTFLARE_DEPLOYMENT_SHA", type: "plain_text", text: sourceSha },
      { name: "REQUEST_ANALYTICS", type: "analytics_engine", dataset: "insightflare_request_events" },
      { name: "INSIGHTFLARE_AE_API_TOKEN", type: "secret_text" }
    ]);
    const run = createRun({ id: "run-2", intent: "update", accountId, sourceSha, artifactDigest: artifact.manifest.artifactDigest, legacyAdoptionApproved: false, now: 0 });
    const done = await runToEnd(run, deps(account.client, artifact));
    expect(done.phase).toBe("succeeded");
    expect(done.steps.slice(1).every(step => step.status === "skipped")).toBe(true);
    expect(account.client.d1SeedInstance).not.toHaveBeenCalled();
  });

  it.each([[true, false], [false, false], [true, true], [false, true]])("repairs missing v0.8 bindings (same SHA: %s, instance support: %s) without replacing existing resources", async (sameSha, supportsInstance) => {
    const artifact = await release(1);
    const migration = supportsInstance ? "0056_oauth_client_bindings.sql" : "0001_t0.sql";
    artifact.migrations[0]!.name = migration;
    artifact.manifest.files[0]!.path = "migrations/" + migration;
    const declared = artifact.manifest.config.bindings as { analyticsEngine: Array<{ binding: string; dataset: string }> };
    declared.analyticsEngine.push({ binding: "INVOCATION_METRICS", dataset: "insightflare_invocation_metrics" });
    const account = fakeAccount({ analyticsEngineEnabled: true });
    const oldId = "023e105f-2a42-4f8b-a1c1-73f6a2a30c0f";
    const newId = "123e105f-2a42-4f8b-a1c1-73f6a2a30c0f";
    const dbId = "8a6f8ac3-8972-4f25-80d1-40ce170a1da9";
    const oldBindings: WorkerBinding[] = [
      { name: "DB", type: "d1", database_id: dbId },
      { name: "SITE_SETTINGS_KV", type: "kv_namespace", namespace_id: "c".repeat(32) },
      { name: "INGEST_DO", type: "durable_object_namespace", class_name: "IngestDurableObject" },
      { name: "MAIN_SECRET", type: "secret_text" },
      { name: "INSIGHTFLARE_AE_API_TOKEN", type: "secret_text" },
      { name: "REQUEST_ANALYTICS", type: "analytics_engine", dataset: "insightflare_request_events" },
      { name: "CUSTOM", type: "plain_text", text: "preserved" },
      { name: "INSIGHTFLARE_DEPLOYMENT_SHA", type: "plain_text", text: sameSha ? sourceSha : "b".repeat(40) }
    ];
    account.workers.set("insightflare", oldBindings);
    account.client.workerInfo.mockResolvedValue({ id: "f".repeat(32), name: "insightflare", subdomain: { enabled: true } });
    const old: WorkerVersion = { id: oldId, migration_tag: "v1", bindings: oldBindings };
    let candidate: WorkerVersion;
    let live = oldId;
    const deployments = () => ({ id: "223e105f-2a42-4f8b-a1c1-73f6a2a30c0f", strategy: "percentage" as const, versions: [{ version_id: live, percentage: 100 }] });
    account.client.workerDeployments.mockImplementation(async () => [deployments()]);
    account.client.workerVersionDetails.mockImplementation(async (_a: string, _n: string, id: string) => id === oldId ? old : candidate);
    account.client.uploadWorkerVersion.mockImplementation(async (_a: string, _n: string, upload: WorkerVersionUpload) => {
      const bindings = (upload.bindings ?? []).map(b => b.type === "inherit"
        ? oldBindings.find(item => item.name === b.name)!
        : b as unknown as WorkerBinding);
      candidate = { id: newId, migration_tag: "v1", bindings, annotations: { "workers/tag": sourceSha } };
      return candidate;
    });
    account.client.createWorkerDeployment.mockImplementation(async (_a: string, _n: string, id: string) => {
      live = id;
      account.workers.set("insightflare", candidate.bindings!);
      return deployments();
    });
    account.client.d1MigrationSnapshot.mockResolvedValue({ accountId, databaseId: dbId, bookmark: "",
      tableNames: ["d1_migrations"], appliedNames: [migration] });
    const overview = await accountOverview({ client: account.client, accountId,
      observed: { kind: "managed", accountId, workerName: "insightflare", deployedSha: sameSha ? sourceSha : "b".repeat(40),
        bindings: { database: true, kv: true, ingest: true }, issues: [] },
      source: null, loadLatestRelease: async () => artifact });
    expect(overview.missingAnalyticsBindings).toEqual(["INVOCATION_METRICS"]);
    expect(overview.blockers).toEqual([]);
    expect(overview.upToDate).toBe(sameSha);
    const form = { adopt: false, passwordMode: "generate" } as unknown as ReviewForm;
    expect(reviewDecision(overview, true, form)).toMatchObject({ available: true, blocked: false, mode: "update", repairBindings: true });
    const run = createRun({ id: "repair", intent: "update", accountId, sourceSha, artifactDigest: artifact.manifest.artifactDigest,
      legacyAdoptionApproved: false, now: 0 });
    const d = deps(account.client, artifact);
    const done = await runToEnd(run, d);
    expect(done.phase).toBe("succeeded");
    expect(live).toBe(newId);
    if (supportsInstance) {
      expect(account.client.d1SeedInstance).toHaveBeenCalledExactlyOnceWith(accountId, dbId, "https://insightflare.acme.workers.dev");
      expect(d.checkHealth).toHaveBeenCalledBefore(account.client.d1SeedInstance);
    } else {
      expect(account.client.d1SeedInstance).not.toHaveBeenCalled();
    }
    expect(account.workers.get("insightflare")).toContainEqual({ type: "analytics_engine", name: "INVOCATION_METRICS", dataset: "insightflare_invocation_metrics" });
    expect(account.workers.get("insightflare")).toContainEqual({ name: "CUSTOM", type: "plain_text", text: "preserved" });
    expect(account.client.createAccountToken).not.toHaveBeenCalled();
    expect(account.client.d1ApplyVerifiedMigration).not.toHaveBeenCalled();
  });

  it.each([1, 2])("only seeds a unique existing custom domain when workers.dev is disabled (%i domains)", async count => {
    const artifact = await release(1);
    artifact.migrations[0]!.name = "0056_oauth_client_bindings.sql";
    const account = fakeAccount({ subdomain: null });
    vi.mocked(account.client.workerDomains).mockResolvedValue(Array.from({ length: count }, (_, i) =>
      ({ hostname: "stats" + i + ".example.org", zoneId: "a".repeat(32), zoneName: "example.org" })));
    const run = createRun({ id: "upgrade", intent: "update", accountId, sourceSha,
      artifactDigest: artifact.manifest.artifactDigest, legacyAdoptionApproved: false, now: 0 });
    run.state.databaseId = "8a6f8ac3-8972-4f25-80d1-40ce170a1da9";
    run.steps = run.steps.map(step => step.id === "health" ? step : { ...step, status: "done" });
    const done = await runToEnd(run, deps(account.client, artifact));
    expect(done.phase).toBe("succeeded");
    if (count === 1) expect(account.client.d1SeedInstance).toHaveBeenCalledWith(accountId, run.state.databaseId, "https://stats0.example.org");
    else expect(account.client.d1SeedInstance).not.toHaveBeenCalled();
  });

  it("rolls back to the previous version when the new one never becomes healthy", async () => {
    const artifact = await release(1);
    const account = fakeAccount();
    artifact.migrations[0]!.name = "0056_oauth_client_bindings.sql";
    artifact.manifest.files[0]!.path = "migrations/" + artifact.migrations[0]!.name;
    const run: PipelineRun = {
      ...createRun({ id: "run-3", intent: "update", accountId, sourceSha, artifactDigest: artifact.manifest.artifactDigest, legacyAdoptionApproved: false, now: 0 }),
      state: { databaseId: "8a6f8ac3-8972-4f25-80d1-40ce170a1da9", previousVersionId: "023e105f-2a42-4f8b-a1c1-73f6a2a30c0f", workerUrl: "https://insightflare.acme.workers.dev" }
    };
    run.steps = run.steps.map(step => step.id === "health" ? step : { ...step, status: "done" });
    const done = await runToEnd(run, deps(account.client, artifact, false));
    expect(done.phase).toBe("failed");
    expect(done.failure?.code).toBe("ROLLED_BACK");
    expect(done.state.rolledBack).toBe(true);
    expect(account.client.d1SeedInstance).not.toHaveBeenCalled();
    expect(account.client.createWorkerDeployment).toHaveBeenCalledWith(accountId, "insightflare", "023e105f-2a42-4f8b-a1c1-73f6a2a30c0f", expect.any(String));
    expect(() => retryRun(done, 5)).toThrow();
  });
});

describe("install preflight and recovery regression", () => {
  it.each(["12345678", "12345678901", "密码也可以是中文字符"])("installs with an accepted custom password", async password => {
    const artifact = await release(1);
    const account = fakeAccount({ analyticsEngineEnabled: true });
    const d = { ...deps(account.client, artifact), adminPassword: async () => password };
    const done = await runToEnd(installRun(artifact), d);
    expect(done.phase).toBe("succeeded");
    const upload = account.client.uploadNewWorkerScript.mock.calls[0]?.[2];
    expect(upload?.bindings.find(b => b.name === "BOOTSTRAP_ADMIN_PASSWORD")?.text).toBe(password);
  });

  it("rejects invalid password, manifest and asset path before creating any resources", async () => {
    for (const reason of ["ADMIN_PASSWORD_INVALID", "MANIFEST_VARIABLES", "ASSET_PATH", "CRON_LIST"]) {
      const artifact = await release(1);
      if (reason === "MANIFEST_VARIABLES") artifact.manifest.config.vars = { "bad-name": "x" };
      if (reason === "ASSET_PATH") artifact.artifact.assets[0]!.path = "invalid path.html";
      if (reason === "CRON_LIST") artifact.manifest.config.crons = ["!"];
      const account = fakeAccount({ analyticsEngineEnabled: true });
      const d = { ...deps(account.client, artifact), adminPassword: async () => reason === "ADMIN_PASSWORD_INVALID" ? "short" : "12345678" };
      const failed = await runToEnd(installRun(artifact), d);
      expect(failed.failure).toMatchObject({ step: "verify", code: "INVALID_SOURCE", reason });
      expect(account.client.createD1Database).not.toHaveBeenCalled();
      expect(account.client.createKvNamespace).not.toHaveBeenCalled();
      expect(account.client.uploadNewWorkerScript).not.toHaveBeenCalled();
    }
  });

  it("resumes a Cron failure without recreating resources or uploading the Worker again", async () => {
    const artifact = await release(1);
    const account = fakeAccount({ analyticsEngineEnabled: true });
    account.client.putWorkerSchedules.mockRejectedValueOnce(new DeployError("UPSTREAM_UNAVAILABLE", "upstream", 502, 1234, "CLOUDFLARE_API", 503));
    const d = deps(account.client, artifact);
    const failed = await runToEnd(installRun(artifact), d);
    expect(failed.failure).toMatchObject({ step: "schedules", code: "UPSTREAM_UNAVAILABLE", cloudflareCode: 1234, upstreamStatus: 503, reason: "CLOUDFLARE_API" });
    const done = await runToEnd(retryRun(failed, 2000), d);
    expect(done.phase).toBe("succeeded");
    expect(account.client.createD1Database).toHaveBeenCalledTimes(1);
    expect(account.client.createKvNamespace).toHaveBeenCalledTimes(1);
    expect(account.client.uploadNewWorkerScript).toHaveBeenCalledTimes(1);
    expect(account.client.putWorkerSchedules).toHaveBeenCalledTimes(2);
  });

  it("reuses the exact uploaded Worker if its upload response was lost", async () => {
    const artifact = await release(1);
    const account = fakeAccount({ analyticsEngineEnabled: true });
    const original = account.client.uploadNewWorkerScript.getMockImplementation()!;
    account.client.uploadNewWorkerScript.mockImplementationOnce(async (...args) => {
      await original(...args);
      throw new DeployError("UPSTREAM_UNAVAILABLE", "lost response", 502);
    });
    const d = deps(account.client, artifact);
    const failed = await runToEnd(installRun(artifact), d);
    expect(failed.failure?.step).toBe("worker");
    const done = await runToEnd(retryRun(failed, 2000), d);
    expect(done.phase, JSON.stringify(done.failure)).toBe("succeeded");
    expect(done.steps.find(step => step.id === "worker")?.note?.code).toBe("REUSED");
    expect(done.state.analyticsEngine).toBe("enabled");
    expect(account.client.uploadNewWorkerScript).toHaveBeenCalledTimes(1);
  });
});

describe("fresh install plan", () => {
  it("derives bindings from the manifest and never inherits", async () => {
    const artifact = await release(1);
    const plan = planFreshInstall(artifact, {
      accountId, databaseId: "8a6f8ac3-8972-4f25-80d1-40ce170a1da9", kvNamespaceId: "c".repeat(32),
      analyticsEngine: true, mainSecret: "s".repeat(43), adminPassword: "Admin-Password-123"
    });
    expect(plan.migrations).toEqual({ new_tag: "v1", steps: [{ new_sqlite_classes: ["IngestDurableObject"] }] });
    expect(plan.bindings.map(b => b.name)).toEqual([
      "DB", "SITE_SETTINGS_KV", "INGEST_DO", "ASSETS", "REQUEST_ANALYTICS", "SESSION_WINDOW_MINUTES",
      "INSIGHTFLARE_AE_ACCOUNT_ID", "INSIGHTFLARE_DEPLOYMENT_SHA", "MAIN_SECRET", "BOOTSTRAP_ADMIN_PASSWORD"
    ]);
    expect(plan.bindings.some(b => b.type === "inherit")).toBe(false);
  });

  it("refuses manifests with unexpected bindings", async () => {
    const artifact = await release(1);
    (artifact.manifest.config.bindings as { d1: string[] }).d1 = ["DB", "OTHER"];
    expect(() => planFreshInstall(artifact, {
      accountId, databaseId: "8a6f8ac3-8972-4f25-80d1-40ce170a1da9", kvNamespaceId: "c".repeat(32),
      analyticsEngine: false, mainSecret: "s".repeat(43), adminPassword: "Admin-Password-123"
    })).toThrow("does not recognise");
  });

  it("generates readable passwords without ambiguous characters", () => {
    const password = generatePassword();
    expect(password).toHaveLength(20);
    expect(password).not.toMatch(/[0O1lI]/);
  });
});

describe("administrator password", () => {
  it("accepts 8 to 128 printable characters", async () => {
    const { validAdminPassword } = await import("../src/routes/pipeline");
    expect(validAdminPassword("12345678")).toBe(true);
    expect(validAdminPassword("密码也可以是中文字符")).toBe(true);
    expect(validAdminPassword("short")).toBe(false);
    expect(validAdminPassword("x".repeat(129))).toBe(false);
    expect(validAdminPassword("tab\tinside")).toBe(false);
    expect(validAdminPassword(12345678)).toBe(false);
  });

  it("marks only install runs as using a chosen password", () => {
    const base = { id: "r", accountId: "a".repeat(32), sourceSha: "d".repeat(40), artifactDigest: "e".repeat(64), legacyAdoptionApproved: false, now: 0, customAdminPassword: true };
    expect(createRun({ ...base, intent: "install" }).customAdminPassword).toBe(true);
    expect(createRun({ ...base, intent: "update" }).customAdminPassword).toBeUndefined();
  });
});

describe("eventually consistent Worker listing", () => {
  it("confirms a Worker missing from the list by looking it up directly", async () => {
    const { discoverDeployment } = await import("../src/providers/cloudflare/discovery");
    const bindings = [
      { name: "DB", type: "d1" }, { name: "SITE_SETTINGS_KV", type: "kv_namespace" },
      { name: "INGEST_DO", type: "durable_object_namespace", class_name: "IngestDurableObject" },
      { name: "INSIGHTFLARE_DEPLOYMENT_SHA", type: "plain_text", text: sourceSha }
    ];
    const client = {
      requireAccount: async () => ({ id: accountId, name: "x" }),
      workerNames: async () => ["something-else"],
      workerExists: async () => true,
      settings: async () => bindings
    };
    expect((await discoverDeployment(client, accountId)).kind).toBe("managed");
    expect((await discoverDeployment({ ...client, workerExists: async () => false }, accountId)).kind).toBe("not-installed");
  });
});

describe("Analytics Engine reader on existing installations", () => {
  const current = (extra: WorkerBinding[] = []) => [
    { name: "DB", type: "d1" }, { name: "SITE_SETTINGS_KV", type: "kv_namespace" },
    { name: "INGEST_DO", type: "durable_object_namespace", class_name: "IngestDurableObject" },
    { name: "INSIGHTFLARE_DEPLOYMENT_SHA", type: "plain_text", text: sourceSha },
    { name: "REQUEST_ANALYTICS", type: "analytics_engine", dataset: "insightflare_request_events" }, ...extra
  ];
  const updateRun = (artifact: ReleaseArtifact) => createRun({ id: "run-ae", intent: "update", accountId, sourceSha,
    artifactDigest: artifact.manifest.artifactDigest, legacyAdoptionApproved: false, now: 0 });

  it("configures a missing reader even when the installation is already current", async () => {
    const artifact = await release(1);
    const account = fakeAccount();
    account.workers.set("insightflare", current());
    const done = await runToEnd(updateRun(artifact), deps(account.client, artifact));
    expect(done.phase).toBe("succeeded");
    expect(done.steps.find(step => step.id === "analytics")).toMatchObject({ status: "done", note: { code: "AE_READER_CONFIGURED" } });
    expect(account.secrets.get("INSIGHTFLARE_AE_API_TOKEN")).toBe("ae-token");
    expect(account.secrets.get("INSIGHTFLARE_AE_ACCOUNT_ID")).toBe(accountId);
    expect(done.steps.find(step => step.id === "stage")?.status).toBe("skipped");
  });

  it("leaves an already configured reader alone", async () => {
    const artifact = await release(1);
    const account = fakeAccount();
    account.workers.set("insightflare", current([{ name: "INSIGHTFLARE_AE_API_TOKEN", type: "secret_text" }]));
    const done = await runToEnd(updateRun(artifact), deps(account.client, artifact));
    expect(done.steps.find(step => step.id === "analytics")).toMatchObject({ status: "skipped", note: { code: "AE_READER_PRESENT" } });
    expect(account.client.createAccountToken).not.toHaveBeenCalled();
  });
});

describe("authorization without API token management", () => {
  it("skips the reader with a clear note instead of trying and failing", async () => {
    const artifact = await release(1);
    const account = fakeAccount({ analyticsEngineEnabled: true });
    const run = createRun({ id: "run-scope", intent: "install", accountId, sourceSha, artifactDigest: artifact.manifest.artifactDigest,
      legacyAdoptionApproved: false, now: 0, analyticsReaderAuthorized: false });
    const done = await runToEnd(run, deps(account.client, artifact));
    expect(done.phase).toBe("succeeded");
    expect(done.steps.find(step => step.id === "analytics")).toMatchObject({ status: "warning", note: { code: "AE_READER_NOT_AUTHORIZED" } });
    expect(account.client.createAccountToken).not.toHaveBeenCalled();
  });
});

describe("installation deployed with Analytics Engine switched off", () => {
  it("does not short-circuit an update to the same commit, so the bindings can be added", async () => {
    const artifact = await release(1);
    const account = fakeAccount();
    account.workers.set("insightflare", [
      { name: "DB", type: "d1" }, { name: "SITE_SETTINGS_KV", type: "kv_namespace" },
      { name: "INGEST_DO", type: "durable_object_namespace", class_name: "IngestDurableObject" },
      { name: "INSIGHTFLARE_DEPLOYMENT_SHA", type: "plain_text", text: sourceSha },
      { name: "INSIGHTFLARE_ANALYTICS_ENGINE_DISABLED", type: "plain_text", text: "1" }
    ]);
    const run = createRun({ id: "run-off", intent: "update", accountId, sourceSha, artifactDigest: artifact.manifest.artifactDigest, legacyAdoptionApproved: false, now: 0 });
    const after = await advanceRun(run, deps(account.client, artifact));
    // It goes on to plan a real upload (the fake account has no version history, so planning stops there).
    expect(after.steps.some(step => step.note?.code === "ALREADY_CURRENT")).toBe(false);
  });
});


describe("custom domain", () => {
  const withDomain = (artifact: ReleaseArtifact) => createRun({ id: "run-domain", intent: "install", accountId, sourceSha,
    artifactDigest: artifact.manifest.artifactDigest, legacyAdoptionApproved: false, now: 0,
    customDomain: { zoneId: "f".repeat(32), zoneName: "example.com", hostname: "insight.example.com" } });

  it.each([false, true])("initializes a compatible release with the checked address, custom=%s", async custom => {
    const artifact = await release(1);
    artifact.migrations[0]!.name = "0056_oauth_client_bindings.sql";
    artifact.manifest.files[0]!.path = "migrations/" + artifact.migrations[0]!.name;
    const account = fakeAccount({ analyticsEngineEnabled: true });
    const done = await runToEnd(custom ? withDomain(artifact) : installRun(artifact), deps(account.client, artifact));
    expect(done.phase).toBe("succeeded");
    expect(account.client.d1SeedInstance).toHaveBeenCalledWith(accountId, done.state.databaseId,
      custom ? "https://insight.example.com" : "https://insightflare.acme.workers.dev");
  });

  it("retries a failed address seed without provisioning resources again", async () => {
    const artifact = await release(1);
    artifact.migrations[0]!.name = "0056_oauth_client_bindings.sql";
    artifact.manifest.files[0]!.path = "migrations/" + artifact.migrations[0]!.name;
    const account = fakeAccount({ analyticsEngineEnabled: true });
    const d = deps(account.client, artifact);
    vi.mocked(account.client.d1SeedInstance).mockRejectedValueOnce(new Error("write failed"));
    const failed = await runToEnd(installRun(artifact), d);
    expect(failed.phase).toBe("failed");
    expect(failed.failure?.step).toBe("health");
    const done = await runToEnd(retryRun(failed, 2_000), d);
    expect(done.phase).toBe("succeeded");
    expect(account.client.d1SeedInstance).toHaveBeenCalledTimes(2);
    expect(account.client.createD1Database).toHaveBeenCalledTimes(1);
  });

  it("attaches the chosen hostname during installation", async () => {
    const artifact = await release(1);
    const account = fakeAccount({ analyticsEngineEnabled: true });
    const done = await runToEnd(withDomain(artifact), deps(account.client, artifact));
    expect(done.phase).toBe("succeeded");
    expect(done.steps.find(step => step.id === "domain")).toMatchObject({ status: "done", note: { code: "DOMAIN_ATTACHED" } });
    expect(done.state.customUrl).toBe("https://insight.example.com");
    expect(account.client.attachWorkerDomain).toHaveBeenCalledWith(accountId, "insightflare", "f".repeat(32), "insight.example.com");
  });

  it("keeps the installation when the hostname cannot be attached", async () => {
    const artifact = await release(1);
    const account = fakeAccount({ analyticsEngineEnabled: true, domainConflict: true });
    const done = await runToEnd(withDomain(artifact), deps(account.client, artifact));
    expect(done.phase).toBe("succeeded");
    expect(done.steps.find(step => step.id === "domain")).toMatchObject({ status: "warning", note: { code: "DOMAIN_FAILED" } });
    expect(done.state.customUrl).toBeUndefined();
  });

  it("skips the step without a chosen domain", async () => {
    const artifact = await release(1);
    const account = fakeAccount({ analyticsEngineEnabled: true });
    const done = await runToEnd(installRun(artifact), deps(account.client, artifact));
    expect(done.steps.find(step => step.id === "domain")?.status).toBe("skipped");
    expect(account.client.attachWorkerDomain).not.toHaveBeenCalled();
  });
});
