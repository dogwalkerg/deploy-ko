import { Hono } from "hono";
import type { Env } from "../types";
import { DeployError } from "../types";
import { CloudflareClient, isHostname } from "../providers/cloudflare/client";
import { discoverDeployment } from "../providers/cloudflare/discovery";
import { resolvePublishedSource, type MainCommit } from "../core/source";
import { githubFetcher } from "../core/github";
import {
  resolveLatestPublicNightly, resolvePublicDeployRelease, downloadVerifiedPublicRelease, type ReleaseArtifact
} from "../core/public-release";
import { accountOverview } from "../core/overview";
import { advanceRun, createRun, retryRun, type PipelineRun, type PipelineIntent, type CustomDomain } from "../core/pipeline";
import { createUninstallRun } from "../core/pipeline";
import { previewUninstall } from "../core/uninstall";
import { generatePassword } from "../core/install-plan";
import { validAdminPassword } from "../lib/admin-password";
export { validAdminPassword } from "../lib/admin-password";
import { runStore, RUN_RETENTION_MS, type StoredRun } from "../session/runs";
import { assertSameOrigin, userToken, grantedScopes, accountApiToken, saveAccountApiToken, ANALYTICS_READER_SCOPES } from "../security/oauth";
import { sealToken, unsealToken } from "../security/crypto";

const ACCOUNT = /^[a-f0-9]{32}$/;
const NO_STORE = { "Cache-Control": "no-store" };

export const pipelineRoutes = new Hono<{ Bindings: Env }>();

function accountParam(value: string | undefined): string {
  const id = (value ?? "").toLowerCase();
  if (!ACCOUNT.test(id)) throw new DeployError("INVALID_ACCOUNT", "Invalid Cloudflare Account ID.");
  return id;
}

/**
 * Permission groups of the short-lived account API token the pipeline runs on.
 * They mirror the OAuth scopes the deploy capability asks for.
 */
const PIPELINE_PERMISSION_GROUPS = [
  "Workers Editor", "Workers KV Storage Read", "Workers KV Storage Write",
  "D1 Read", "D1 Write", "Zone Read", "Account Analytics Read",
  "Account API Tokens Write", "Account Settings Read"
];
const PIPELINE_TOKEN_LIFETIME_MS = 2 * 60 * 60_000;

async function authorizedClient(c: { env: Env } & Parameters<typeof userToken>[0], accountId: string) {
  const oauth = new CloudflareClient(await userToken(c));
  // Anyone who can reach this account with their own authorization may see
  // and continue its run; nobody else can.
  await oauth.requireAccount(accountId);

  const cached = await accountApiToken(c, accountId);
  if (cached) return new CloudflareClient(cached);

  // Cloudflare refuses OAuth access tokens on the Workers static-asset upload API
  // (HTTP 403 "No access to the specified resource"), while an account API token that
  // carries the same permission groups is accepted. Mint a short-lived, account-scoped
  // API token from the OAuth session and run this account's pipeline on it.
  try {
    const groups = await oauth.accountTokenPermissionGroups(accountId);
    const wanted = PIPELINE_PERMISSION_GROUPS
      .map(name => groups.find(group => group.name === name))
      .filter((group): group is { id: string; name: string } => Boolean(group));
    if (!wanted.some(group => group.name === "Workers Editor")) {
      throw new DeployError("UNAVAILABLE", "The Workers Editor permission group is not available for this authorization.", 403);
    }
    const expiresOn = new Date(Date.now() + PIPELINE_TOKEN_LIFETIME_MS).toISOString().replace(/\.\d{3}Z$/, "Z");
    const created = await oauth.createAccountToken(accountId, "InsightFlare Deploy (temporary session token)", wanted.map(group => group.id), expiresOn);
    await saveAccountApiToken(c, accountId, created.value);
    return new CloudflareClient(created.value);
  } catch (error) {
    // Narrower authorizations (for example D1 read only) cannot mint a token; keep using OAuth.
    console.log(JSON.stringify({ event: "pipeline_token_unavailable", message: error instanceof Error ? error.message : String(error) }));
    return oauth;
  }
}

/** Verified archive for exactly this SHA/digest (fails if nightly has moved on). */
async function loadPinnedRelease(github: typeof fetch, sha: string, artifactDigest: string): Promise<ReleaseArtifact> {
  let pointer;
  try {
    pointer = await resolvePublicDeployRelease(sha, github);
  } catch (error) {
    // Nightly keeps only the newest build: once its pointer moves, the pinned one is unavailable.
    if (error instanceof DeployError && error.code === "UNAVAILABLE" && error.status === 409) {
      throw new DeployError("SOURCE_MOVED", "A newer official build replaced the reviewed one. Start the deployment again.", 409);
    }
    throw error;
  }
  if (pointer.artifactDigest !== artifactDigest) {
    throw new DeployError("SOURCE_MOVED", "The official build for this commit changed. Start the deployment again.", 409);
  }
  return downloadVerifiedPublicRelease(pointer, github);
}

async function checkHealth(url: string): Promise<boolean> {
  try {
    const response = await fetch(url + "/healthz", {
      redirect: "manual", headers: { Accept: "application/json" }, signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) return false;
    const body = await response.json().catch(() => null) as { ok?: unknown; service?: unknown } | null;
    return body?.ok === true && body.service === "insightflare";
  } catch {
    return false;
  }
}

/** Unknown grants (Cloudflare did not report scopes) are attempted; known ones must include both. */
async function readerAuthorized(c: Parameters<typeof grantedScopes>[0]): Promise<boolean> {
  const scopes = await grantedScopes(c);
  return scopes === null || ANALYTICS_READER_SCOPES.every(scope => scopes.includes(scope));
}

/**
 * The hostname is built here from one of the account's own zones plus an
 * optional subdomain, so a request cannot route the Worker anywhere else.
 */
async function resolveCustomDomain(
  client: CloudflareClient, accountId: string, input: { zoneId?: unknown; subdomain?: unknown }
): Promise<CustomDomain> {
  const zone = (await client.zones(accountId)).find(item => item.id === input.zoneId);
  const subdomain = typeof input.subdomain === "string" ? input.subdomain.trim().toLowerCase() : "";
  const hostname = subdomain ? subdomain + "." + zone?.name : zone?.name ?? "";
  if (!zone || !isHostname(hostname)) {
    throw new DeployError("INVALID_SOURCE", "Choose one of the account's domains and a valid subdomain.");
  }
  return { zoneId: zone.id, zoneName: zone.name, hostname };
}


/**
 * A generated bootstrap password is shown only once the installation has
 * finished; a password the user chose is never sent back.
 */
async function publicRun(env: Env, stored: StoredRun) {
  let adminPassword: string | null = null;
  const custom = stored.run?.customAdminPassword === true;
  if (stored.run?.intent === "install" && stored.run.phase === "succeeded" && !custom && stored.adminPassword && env.SESSION_ENCRYPTION_KEY) {
    try { adminPassword = await unsealToken(stored.adminPassword, env.SESSION_ENCRYPTION_KEY); }
    catch { adminPassword = null; }
  }
  return {
    run: stored.run,
    busy: stored.busy,
    admin: adminPassword ? { username: "admin", password: adminPassword }
      : custom && stored.run?.phase === "succeeded" ? { username: "admin", password: null } : null
  };
}

pipelineRoutes.get("/:accountId/overview", async c => {
  const accountId = accountParam(c.req.param("accountId"));
  const client = await authorizedClient(c, accountId);
  const observed = await discoverDeployment(client, accountId);
  const github = githubFetcher(c.env.GITHUB_TOKEN);
  let sourceMetadata: Promise<MainCommit> | undefined;
  const overview = await accountOverview({
    client, accountId, observed, source: null,
    loadLatestRelease: async () => {
      const pointer = await resolveLatestPublicNightly(github);
      sourceMetadata = resolvePublishedSource(pointer.sha, github);
      return downloadVerifiedPublicRelease(pointer, github);
    }
  });
  if (overview.release && sourceMetadata) overview.source = await sourceMetadata;
  // The Analytics Engine probe is a heuristic; keep its outcome visible in Workers Logs.
  console.log(JSON.stringify({ event: "overview", kind: overview.deployment.kind, analyticsEngine: overview.analyticsEngine ?? null, analyticsReader: overview.analyticsReader ?? null,
    zones: overview.zones?.length ?? null, zonesError: overview.zonesError ?? null, customDomains: overview.customDomains?.length ?? null }));
  return c.json({ overview }, 200, NO_STORE);
});

pipelineRoutes.get("/:accountId/run", async c => {
  const accountId = accountParam(c.req.param("accountId"));
  await authorizedClient(c, accountId);
  return c.json(await publicRun(c.env, await runStore.read(c.env, accountId)), 200, NO_STORE);
});

pipelineRoutes.get("/:accountId/uninstall", async c => {
  const accountId = accountParam(c.req.param("accountId"));
  const client = await authorizedClient(c, accountId);
  const stored = await runStore.read(c.env, accountId);
  if (stored.busy || stored.run?.phase === "running") throw new DeployError("UNAVAILABLE", "Finish the active run first.", 409);
  return c.json({ plan: await previewUninstall(client, accountId, stored.run) }, 200, NO_STORE);
});

pipelineRoutes.post("/:accountId/uninstall", async c => {
  assertSameOrigin(c);
  const accountId = accountParam(c.req.param("accountId"));
  const body = await c.req.json().catch(() => null) as { digest?: string; confirmation?: string } | null;
  if (body?.confirmation !== "insightflare") throw new DeployError("INVALID_SOURCE", "Type insightflare to confirm deletion.");
  const client = await authorizedClient(c, accountId);
  const stored = await runStore.read(c.env, accountId);
  if (stored.busy || stored.run?.phase === "running") throw new DeployError("UNAVAILABLE", "Finish the active run first.", 409);
  const plan = await previewUninstall(client, accountId, stored.run);
  if (body.digest !== plan.digest) throw new DeployError("SOURCE_MOVED", "Uninstall plan changed. Review again.", 409);
  const scopes = await grantedScopes(c);
  const required = [...(plan.workerId || plan.domains.length ? ["workers-scripts.edit"] : []),
    ...(plan.database ? ["d1.write"] : []), ...(plan.kv ? ["workers-kv-storage.write"] : [])];
  if (scopes && required.some(scope => !scopes.includes(scope))) {
    throw new DeployError("UNAVAILABLE", "Re-authorize Cloudflare with the required write permissions before uninstalling.", 403);
  }
  const run = createUninstallRun(crypto.randomUUID(), plan, Date.now());
  return c.json(await publicRun(c.env, await runStore.create(c.env, accountId, run)), 200, NO_STORE);
});

pipelineRoutes.post("/:accountId/run", async c => {
  assertSameOrigin(c);
  const accountId = accountParam(c.req.param("accountId"));
  const body = await c.req.json().catch(() => null) as {
    intent?: string; sourceSha?: string; artifactDigest?: string; legacyAdoptionApproved?: boolean; adminPassword?: unknown;
    customDomain?: { zoneId?: unknown; subdomain?: unknown } | null;
  } | null;
  if (!body || (body.intent !== "install" && body.intent !== "update")) {
    throw new DeployError("INVALID_SOURCE", "Intent must be install or update.");
  }
  const chosenPassword = body.adminPassword === undefined || body.adminPassword === "" ? null : body.adminPassword;
  if (chosenPassword !== null && !validAdminPassword(chosenPassword)) {
    throw new DeployError("INVALID_SOURCE", "The administrator password must be 8 to 128 printable characters.", 400, undefined, "ADMIN_PASSWORD_INVALID");
  }
  const client = await authorizedClient(c, accountId);
  const observed = await discoverDeployment(client, accountId);
  const expected: PipelineIntent | null = observed.kind === "not-installed" ? "install"
    : observed.kind === "managed" || observed.kind === "legacy-candidate" ? "update" : null;
  if (expected !== body.intent) {
    throw new DeployError("SOURCE_MOVED", "The account changed since the review. Refresh and review again.", 409);
  }
  // The reviewed commit must still be what the official nightly channel serves.
  const pointer = await resolveLatestPublicNightly(githubFetcher(c.env.GITHUB_TOKEN));
  if (pointer.sha !== body.sourceSha || pointer.artifactDigest !== body.artifactDigest) {
    throw new DeployError("SOURCE_MOVED", "A newer official build was published. Review the plan again.", 409);
  }
  const now = Date.now();
  const run = createRun({
    id: crypto.randomUUID(), intent: body.intent, accountId,
    sourceSha: pointer.sha, artifactDigest: pointer.artifactDigest,
    configurationOnly: observed.kind === "managed" && observed.deployedSha === pointer.sha,
    legacyAdoptionApproved: body.legacyAdoptionApproved === true, now,
    customAdminPassword: chosenPassword !== null,
    analyticsReaderAuthorized: await readerAuthorized(c),
    customDomain: body.customDomain ? await resolveCustomDomain(client, accountId, body.customDomain) : undefined
  });
  let sealed;
  if (run.intent === "install") {
    if (!c.env.SESSION_ENCRYPTION_KEY) throw new DeployError("MISCONFIGURED", "Session encryption is not configured.", 503);
    sealed = await sealToken(chosenPassword ?? generatePassword(), c.env.SESSION_ENCRYPTION_KEY, now + RUN_RETENTION_MS);
  }
  return c.json(await publicRun(c.env, await runStore.create(c.env, accountId, run, sealed)), 200, NO_STORE);
});

/** Executes the next step of the run once; the browser calls it until the run settles. */
pipelineRoutes.post("/:accountId/run/advance", async c => {
  assertSameOrigin(c);
  const accountId = accountParam(c.req.param("accountId"));
  const { runId } = await c.req.json().catch(() => ({})) as { runId?: string };
  if (typeof runId !== "string") throw new DeployError("INVALID_SOURCE", "runId is required.");
  const client = await authorizedClient(c, accountId);
  const { run, leaseId } = await runStore.lease(c.env, accountId, runId);
  let next: PipelineRun;
  try {
    next = await advanceRun(run, {
      client,
      loadRelease: (sha, digest) => loadPinnedRelease(githubFetcher(c.env.GITHUB_TOKEN), sha, digest),
      adminPassword: async () => {
        const stored = await runStore.read(c.env, accountId);
        if (!stored.adminPassword || !c.env.SESSION_ENCRYPTION_KEY) {
          throw new DeployError("UNAVAILABLE", "The generated administrator password is no longer available. Start again.", 409);
        }
        return unsealToken(stored.adminPassword, c.env.SESSION_ENCRYPTION_KEY);
      },
      checkHealth,
      now: () => Date.now()
    });
  } catch (error) {
    // advanceRun records step failures itself; this is a defect or storage failure.
    await runStore.commit(c.env, accountId, leaseId, run);
    throw error;
  }
  let stored = await runStore.commit(c.env, accountId, leaseId, next);
  // A password the user chose is never shown again, so there is no reason to keep it.
  if (next.phase === "succeeded" && next.customAdminPassword && stored.adminPassword) {
    stored = await runStore.forgetPassword(c.env, accountId, next.id);
  }
  const settled = run.phase === "running" && next.phase !== "running" &&
    stored.run?.id === next.id && stored.run.phase === next.phase && stored.run.updatedAt === next.updatedAt;
  // Only the request that committed these transitions reports them, even when
  // a different tab has a stale view of the same run.
  const settledStepIds = stored.run?.id === next.id && stored.run.updatedAt === next.updatedAt
    ? next.steps.filter((step, i) => run.steps[i]?.status === "pending" && step.status !== "pending").map(step => step.id)
    : [];
  return c.json({ ...await publicRun(c.env, stored), settled, settledStepIds }, 200, NO_STORE);
});

pipelineRoutes.post("/:accountId/run/retry", async c => {
  assertSameOrigin(c);
  const accountId = accountParam(c.req.param("accountId"));
  const { runId } = await c.req.json().catch(() => ({})) as { runId?: string };
  await authorizedClient(c, accountId);
  const stored = await runStore.read(c.env, accountId);
  if (!stored.run || stored.run.id !== runId) throw new DeployError("SOURCE_MOVED", "This deployment run no longer exists.", 409);
  const retry = retryRun(stored.run, Date.now());
  return c.json(await publicRun(c.env, await runStore.replace(c.env, accountId, retry, stored.run.updatedAt)), 200, NO_STORE);
});

pipelineRoutes.post("/:accountId/run/dismiss", async c => {
  assertSameOrigin(c);
  const accountId = accountParam(c.req.param("accountId"));
  const { runId } = await c.req.json().catch(() => ({})) as { runId?: string };
  if (typeof runId !== "string") throw new DeployError("INVALID_SOURCE", "runId is required.");
  await authorizedClient(c, accountId);
  return c.json(await publicRun(c.env, await runStore.dismiss(c.env, accountId, runId)), 200, NO_STORE);
});

/** The user confirmed they stored the administrator password; forget it now. */
pipelineRoutes.post("/:accountId/run/password-saved", async c => {
  assertSameOrigin(c);
  const accountId = accountParam(c.req.param("accountId"));
  const { runId } = await c.req.json().catch(() => ({})) as { runId?: string };
  if (typeof runId !== "string") throw new DeployError("INVALID_SOURCE", "runId is required.");
  await authorizedClient(c, accountId);
  return c.json(await publicRun(c.env, await runStore.forgetPassword(c.env, accountId, runId)), 200, NO_STORE);
});
