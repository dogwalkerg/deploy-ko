import { describe, expect, it } from "vitest";
import { failureProperties, reviewProperties, runProperties, settledStepProperties, uninstallProperties } from "../src/client/analytics-properties";
import { createRun, retryRun } from "../src/core/pipeline";
import type { AccountOverview } from "../src/core/overview";

const run = () => createRun({
  id: "private-run", accountId: "a".repeat(32), intent: "update", sourceSha: "b".repeat(40),
  artifactDigest: "c".repeat(64), legacyAdoptionApproved: false, configurationOnly: true, now: 100,
  customDomain: { hostname: "private.example.com", zoneName: "example.com", zoneId: "private-zone" }
});

describe("deployment analytics", () => {
  it("records reviewed options without resource identities", () => {
    const overview: AccountOverview = {
      deployment: { kind: "managed", workerName: "private-worker", deployedSha: "private-sha" },
      source: null, release: null, intent: "update", upToDate: true,
      analyticsEngine: "enabled", analyticsReader: "switched-off", blockers: [],
      customDomains: ["private.example.com"]
    };
    expect(reviewProperties(overview, false)).toMatchObject({
      ae_enable: true, ae_reader: true, ae_reader_authorized: true
    });
    expect(JSON.stringify(reviewProperties(overview, false))).not.toContain("private");
  });

  it("reports step outcomes and timings without notes, URLs or identifiers", () => {
    const before = run();
    const after = { ...before, updatedAt: 500, phase: "succeeded" as const,
      steps: before.steps.map(step => step.id === "domain"
        ? { ...step, status: "warning" as const, executionMs: 40, attempts: 1,
            note: { code: "DOMAIN_FAILED", message: "private-token", params: { host: "private.example.com" } } }
        : { ...step, status: "skipped" as const, note: { code: "ALREADY_CURRENT" } }) };
    expect(settledStepProperties(before, after, ["domain"])).toEqual([
      { mode: "configure", step: "domain", status: "warning", code: "DOMAIN_FAILED", execution_ms: 40, attempts: 1 }
    ]);
    expect(settledStepProperties(before, after, [])).toEqual([]);
    expect(settledStepProperties(after, after)).toEqual([]);
    const summary = runProperties(after);
    expect(summary).toMatchObject({ custom_domain: true, domain_result: "DOMAIN_FAILED", warning_count: 1,
      worker_redeploy: false, elapsed_ms: 400, execution_ms: 40, execution_complete: true });
    expect(JSON.stringify(summary)).not.toContain("private");
    expect(JSON.stringify(settledStepProperties(before, after))).not.toContain("private");
  });

  it("preserves earlier execution timing on retry and omits unknown legacy timing", () => {
    const original = run();
    expect(runProperties(original)).not.toHaveProperty("execution_ms");
    const failed = { ...original, phase: "failed" as const, steps: original.steps.map(step =>
      step.id === "verify" ? { ...step, status: "failed" as const, attempts: 1, executionMs: 25 } : step) };
    const resumed = retryRun(failed, 200);
    expect(resumed.steps[0]).toMatchObject({ status: "pending", attempts: 1, executionMs: 25 });
  });

  it("reports only bounded error identifiers, not arbitrary messages or reasons", () => {
    expect(failureProperties({ cloudflareCode: 10089, upstreamStatus: 403, reason: "CLOUDFLARE_API" }))
      .toEqual({ cf_error_code: 10089, upstream_http_status: 403, error_reason: "CLOUDFLARE_API" });
    expect(failureProperties({ cloudflareCode: -1, upstreamStatus: 999, reason: "private-token" })).toEqual({});
    const before = run();
    const after = { ...before, phase: "failed" as const, failure: { step: "verify" as const, code: "INVALID_SOURCE", message: "private-token", reason: "MANIFEST_BINDINGS" },
      steps: before.steps.map(step => step.id === "verify" ? { ...step, status: "failed" as const, note: { code: "INVALID_SOURCE", message: "private-token", reason: "MANIFEST_BINDINGS" } } : step) };
    expect(runProperties(after)).toMatchObject({ error_reason: "MANIFEST_BINDINGS" });
    expect(settledStepProperties(before, after)[0]).toMatchObject({ error_reason: "MANIFEST_BINDINGS" });
    expect(JSON.stringify([runProperties(after), settledStepProperties(before, after)])).not.toContain("private-token");
  });

  it("records uninstall resource categories, not IDs or domain names", () => {
    const plan = { accountId: "private-account", workerId: "private-worker", deployedSha: "private-sha",
      database: { id: "private-db", name: "private-name" }, kv: null,
      domains: ["private.example.com"], domainBindings: [], cleanupRunId: null, digest: "private-digest" };
    expect(uninstallProperties(plan)).toEqual({ kind: "installation", remove_worker: true,
      remove_database: true, remove_kv: false, domain_count: 1 });
  });
});
