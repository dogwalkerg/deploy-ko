import type { AccountOverview, PipelineRun, PipelineStep } from "./api";
import type { UninstallPlan } from "../core/uninstall";
import { safeFailureDetails, type FailureDetails } from "../types";

export type EventProperties = Record<string, string | number | boolean>;
const props = (values: Record<string, string | number | boolean | undefined>): EventProperties =>
  Object.fromEntries(Object.entries(values).filter((entry): entry is [string, string | number | boolean] => entry[1] !== undefined));

export function failureProperties(value: FailureDetails = {}): EventProperties {
  const { cloudflareCode, upstreamStatus, reason } = safeFailureDetails(value);
  return props({ cf_error_code: cloudflareCode, upstream_http_status: upstreamStatus, error_reason: reason });
}

export function runMode(run: PipelineRun) {
  return run.intent === "update" && (run.configurationOnly || run.state.previousSha === run.sourceSha)
    ? "configure" : run.intent;
}

export function reviewProperties(overview: AccountOverview, readerMissing: boolean): EventProperties {
  return props({
    deployment_kind: overview.deployment.kind,
    ae_status: overview.analyticsEngine ?? "unknown",
    ae_reader_status: overview.analyticsReader ?? "unknown",
    ae_reader_authorized: !readerMissing,
    ae_enable: overview.analyticsReader === "switched-off",
    ae_reader: overview.analyticsReader === "missing" || overview.analyticsReader === "switched-off" || Boolean(overview.install?.analyticsDatasets.length && overview.analyticsEngine !== "disabled"),
    migrations: overview.install?.migrations ?? overview.update?.pendingMigrations,
    database_action: overview.install?.database.action,
    kv_action: overview.install?.kvNamespace.action,
    legacy_adoption: overview.update?.legacyAdoptionRequired,
    do_migration: overview.update?.durableObjectMigration,
    destructive_migrations: overview.update?.destructiveMigrations,
    workers_dev_available: overview.install ? Boolean(overview.install.workersDevSubdomain) : undefined
  });
}

export function uninstallProperties(plan: UninstallPlan): EventProperties {
  return props({ kind: plan.cleanupRunId ? "cleanup" : "installation", remove_worker: Boolean(plan.workerId),
    remove_database: Boolean(plan.database), remove_kv: Boolean(plan.kv), domain_count: plan.domains.length });
}

export function runProperties(run: PipelineRun): EventProperties {
  const step = (id: PipelineStep["id"]) => run.steps.find(item => item.id === id);
  const executionKnown = run.steps.some(item => item.executionMs !== undefined);
  const executionComplete = run.steps.every(item => item.status === "pending" || item.note?.code === "ALREADY_CURRENT" && item.status === "skipped" || item.executionMs !== undefined);
  return props({
    mode: runMode(run),
    ...(run.failure ? failureProperties(run.failure) : {}),
    password_mode: run.intent === "install" ? run.customAdminPassword ? "custom" : "generated" : undefined,
    worker_ready: run.intent === "install" && run.phase !== "running" ? ["done", "warning"].includes(step("worker")?.status ?? "") : undefined,
    ...(run.uninstallPlan ? uninstallProperties(run.uninstallPlan) : {}),
    custom_domain: Boolean(run.customDomain),
    ae_reader_authorized: run.intent === "uninstall" ? undefined : !run.analyticsReaderNotAuthorized,
    ae_status: run.state.analyticsEngine,
    ae_reader_result: step("analytics")?.note?.code,
    domain_result: step("domain")?.note?.code,
    worker_redeploy: run.intent === "update" && run.phase !== "running" ? step("activate")?.status === "done" : undefined,
    worker_uploaded: run.intent === "install" && run.phase !== "running" ? ["done", "warning"].includes(step("worker")?.status ?? "") && step("worker")?.note?.code !== "REUSED" : undefined,
    ae_enabled_in_run: run.intent === "update" && run.phase !== "running" ? step("stage")?.note?.code === "AE_ENABLED" : undefined,
    migrations_applied: run.state.migrationsApplied,
    warning_count: run.steps.filter(item => item.status === "warning").length,
    health_attempts: run.state.healthAttempts,
    rolled_back: run.state.rolledBack,
    elapsed_ms: run.phase === "running" ? undefined : Math.max(0, run.updatedAt - run.createdAt),
    execution_complete: executionKnown ? executionComplete : undefined,
    execution_ms: executionKnown ? run.steps.reduce((sum, item) => sum + (item.executionMs ?? 0), 0) : undefined
  });
}

export function settledStepProperties(previous: PipelineRun, current: PipelineRun, settledIds?: readonly PipelineStep["id"][]): EventProperties[] {
  return current.steps.flatMap(step => {
    const before = previous.steps.find(item => item.id === step.id);
    if (settledIds && !settledIds.includes(step.id)) return [];
    if (!before || before.status !== "pending" || step.status === "pending") return [];
    return [props({ mode: runMode(current), step: step.id, status: step.status, code: step.note?.code, ...failureProperties(step.note),
      execution_ms: step.executionMs ?? (step.status === "skipped" && step.note?.code === "ALREADY_CURRENT" ? 0 : undefined), attempts: step.attempts ?? (step.status === "skipped" && step.note?.code === "ALREADY_CURRENT" ? 0 : undefined) })];
  });
}
