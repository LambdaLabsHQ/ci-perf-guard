// Pure functional CI/CD performance evaluation core.
//
// Separates runner queue delay from active execution across repositories,
// supports both high-frequency sliding-window budgets and low-frequency
// step-regression + failure-streak detection, attributes pool-level queue
// pressure separately from repo-level execution regressions, and computes
// ratchet tightening opportunities without mutating inputs.

export const DEFAULT_CONTROL_JOBS = new Set([
  "changes",
  "ci",
  "matrix.name",
]);

const DEFAULT_LEDGER_SKIP_STEP = "Reuse a passing result for identical content";
const RUN_WORK_STEP = /^Run\b/u;

export function parseTimestampMs(value) {
  if (typeof value !== "string" || !value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function elapsedSec(startIsoOrMs, endIsoOrMs) {
  const start = typeof startIsoOrMs === "number" ? startIsoOrMs : parseTimestampMs(startIsoOrMs);
  const end = typeof endIsoOrMs === "number" ? endIsoOrMs : parseTimestampMs(endIsoOrMs);
  if (start === null || end === null) return null;
  return Math.max(0, Math.round((end - start) / 1000));
}

/** Nearest-rank percentile for finite numbers; returns null on empty input. */
export function percentile(values, fraction) {
  const sorted = values
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * fraction) - 1),
  );
  return sorted[index];
}

export function normalizeJobName(rawName, controlJobs = DEFAULT_CONTROL_JOBS) {
  if (typeof rawName !== "string") return null;
  const name = rawName.replace(/^.* \/ /u, "").trim();
  if (!name || controlJobs.has(name) || name.includes("${{") || name.includes("needs.")) {
    return null;
  }
  return name;
}

export function isLedgerSkippedJob(job, ledgerStepName = DEFAULT_LEDGER_SKIP_STEP) {
  if (!Array.isArray(job?.steps) || job.steps.length === 0) return false;
  const ledgerStep = job.steps.find((s) => s.name === ledgerStepName);
  if (!ledgerStep || ledgerStep.conclusion !== "success") return false;
  const workSteps = job.steps.filter((s) => typeof s.name === "string" && RUN_WORK_STEP.test(s.name));
  return workSteps.length > 0 && workSteps.every((s) => s.conclusion === "skipped");
}

/**
 * Pure: extract queue delay and active execution time from a single GitHub
 * `workflow_job` payload (webhook or REST API).
 */
export function summarizeWorkflowJob(job, { repo = "", workflow = "" } = {}) {
  if (!job || typeof job !== "object") return null;
  const conclusion = String(job.conclusion || "");
  if (conclusion !== "success" && conclusion !== "failure") return null;
  const createdMs = parseTimestampMs(job.created_at);
  const startedMs = parseTimestampMs(job.started_at) ?? createdMs;
  const completedMs = parseTimestampMs(job.completed_at);
  const execSec = elapsedSec(startedMs, completedMs);
  const queueSec = elapsedSec(createdMs, startedMs);
  const wallSec = elapsedSec(createdMs, completedMs);
  if (execSec === null) return null;
  return {
    kind: "job",
    repo: String(repo || ""),
    workflow: String(workflow || job.workflow_name || ""),
    job: String(job.name || ""),
    jobId: Number(job.id) || 0,
    runId: Number(job.run_id) || 0,
    conclusion,
    runnerName: String(job.runner_name || ""),
    runnerGroup: String(job.runner_group_name || ""),
    labels: Array.isArray(job.labels) ? job.labels.map(String) : [],
    branch: String(job.head_branch || ""),
    createdAt: String(job.created_at || ""),
    completedAt: String(job.completed_at || ""),
    queueSec: queueSec ?? 0,
    execSec,
    wallSec: wallSec ?? execSec,
    url: String(job.html_url || ""),
  };
}

/**
 * Pure: summarize a completed GitHub `workflow_run` with optional `jobs` list.
 * When `jobs` are provided, computes true queue-free critical-path execution
 * and maximum job queue delay (partial-rerun aware and ledger-skip aware).
 * When `jobs` are omitted (webhook-only `workflow_run` mode), falls back to
 * run-level `created_at` / `run_started_at` / `updated_at`.
 */
export function summarizeWorkflowRun(run, jobs = null, options = {}) {
  if (!run || typeof run !== "object") return null;
  const conclusion = String(run.conclusion || "");
  if (conclusion !== "success" && conclusion !== "failure") return null;

  const repo = String(options.repo || run.repository?.full_name || "");
  const workflow = String(options.workflow || run.name || run.workflowName || "");
  const event = String(run.event || "");
  const branch = String(run.head_branch || run.headBranch || "");
  const defaultBranch = String(options.defaultBranch || run.repository?.default_branch || "main");
  const createdAt = String(run.created_at || run.createdAt || "");
  const startedAt = String(run.run_started_at || run.runStartedAt || createdAt);
  const updatedAt = String(run.updated_at || run.updatedAt || "");

  const wallSec = elapsedSec(createdAt, updatedAt) ?? 0;
  let execSec = elapsedSec(startedAt, updatedAt) ?? wallSec;
  let queueSec = elapsedSec(createdAt, startedAt) ?? 0;
  let criticalJob = null;
  const jobDurations = {};

  if (Array.isArray(jobs) && jobs.length > 0) {
    const controlJobs = options.controlJobs ?? DEFAULT_CONTROL_JOBS;
    const changesJob = jobs.find((j) => j.name?.replace(/^.* \/ /u, "") === "changes");
    const changesCompletedMs = parseTimestampMs(changesJob?.completed_at);
    const attemptStartMs = (Number(run.run_attempt) || 1) > 1 ? parseTimestampMs(startedAt) : null;
    const reusedChanges = attemptStartMs !== null && changesCompletedMs !== null && changesCompletedMs < attemptStartMs;

    const queues = [];
    let maxExec = -1;
    for (const job of jobs) {
      if (job.conclusion !== "success") continue;
      const name = normalizeJobName(job.name, controlJobs);
      if (!name || isLedgerSkippedJob(job)) continue;
      const jStart = parseTimestampMs(job.started_at);
      const jEnd = parseTimestampMs(job.completed_at);
      const jExec = elapsedSec(jStart, jEnd);
      if (jExec === null) continue;
      jobDurations[name] = jExec;
      if (jExec > maxExec) {
        maxExec = jExec;
        criticalJob = name;
      }
      const jCreated = parseTimestampMs(job.created_at);
      let qOrigin = changesCompletedMs ?? jCreated;
      if (reusedChanges && jStart >= attemptStartMs) {
        qOrigin = jCreated !== null && jCreated >= attemptStartMs && jCreated <= jStart ? jCreated : attemptStartMs;
      }
      const qSec = elapsedSec(qOrigin, jStart);
      if (qSec !== null) queues.push(qSec);
    }
    if (maxExec >= 0) execSec = maxExec;
    if (queues.length > 0) queueSec = Math.max(...queues);
  }

  return {
    kind: "run",
    repo,
    workflow,
    runId: Number(run.id || run.databaseId) || 0,
    attempt: Number(run.run_attempt) || 1,
    event,
    branch,
    defaultBranch,
    conclusion,
    createdAt,
    updatedAt,
    wallSec,
    execSec,
    queueSec,
    criticalJob,
    jobs: jobDurations,
    url: String(run.html_url || run.url || ""),
  };
}

/** Pure: bounded ring-buffer append/deduplicate by runId/jobId. */
export function appendSample(samples, entry, maxSamples = 120) {
  if (!entry) return Array.isArray(samples) ? [...samples] : [];
  const keyOf = (s) => (s.kind === "job" ? `job:${s.jobId}` : `run:${s.runId}:${s.attempt ?? 1}`);
  const byKey = new Map((Array.isArray(samples) ? samples : []).map((s) => [keyOf(s), s]));
  byKey.set(keyOf(entry), entry);
  return [...byKey.values()]
    .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || (a.runId - b.runId))
    .slice(-Math.max(1, maxSamples));
}

/**
 * Pure: evaluate one target's samples against parameterized budgets.
 * Separates:
 *   - `repo:exec` (active execution P50 budget & step regression)
 *   - `pool:queue` (runner queue P90 threshold)
 *   - `repo:failure-streak` (consecutive default-branch failures)
 * Returns structured metrics, actionable alerts (respecting cooldowns),
 * suppressed alerts (in cooldown), and ratchet tightening suggestions.
 */
export function evaluateTarget(target, samples, alertsState = {}, { nowIso = new Date().toISOString() } = {}) {
  const repo = String(target.repo || "");
  const workflowFilter = Array.isArray(target.workflows) && target.workflows.length > 0
    ? new Set(target.workflows)
    : null;
  const windowSize = Number(target.windowSize) || 20;
  const baselineWindowSize = Number(target.baselineWindowSize) || 40;
  const minSamples = Number(target.minSamples) || 4;
  const execBudgetSec = Number(target.execBudgetSec) || 60;
  const queueBudgetSec = Number(target.queueBudgetSec) || 180;
  const stepFactor = Number(target.stepFactor) || 1.5;
  const stepMinDeltaSec = Number(target.stepMinDeltaSec) || 15;
  const maxConsecutiveFailures = Number(target.maxConsecutiveFailures) || 3;
  const cooldownMs = (Number(target.cooldownHours) || 72) * 3600 * 1000;
  const nowMs = parseTimestampMs(nowIso) ?? Date.now();

  const matching = (Array.isArray(samples) ? samples : []).filter((s) => {
    if (repo && s.repo && s.repo !== repo) return false;
    if (workflowFilter && !workflowFilter.has(s.workflow)) return false;
    return true;
  });

  const sorted = [...matching].sort(
    (a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || (a.runId - b.runId),
  );

  const okSamples = sorted.filter((s) => s.conclusion === "success");
  const recentOk = okSamples.slice(-windowSize);
  const priorStart = Math.max(0, okSamples.length - recentOk.length - baselineWindowSize);
  const priorEnd = Math.max(0, okSamples.length - recentOk.length);
  const baselineOk = okSamples.slice(priorStart, priorEnd);

  const execP50 = percentile(recentOk.map((s) => s.execSec), 0.5);
  const execP90 = percentile(recentOk.map((s) => s.execSec), 0.9);
  const wallP50 = percentile(recentOk.map((s) => s.wallSec), 0.5);
  const wallP90 = percentile(recentOk.map((s) => s.wallSec), 0.9);
  const queueP50 = percentile(recentOk.map((s) => s.queueSec), 0.5);
  const queueP90 = percentile(recentOk.map((s) => s.queueSec), 0.9);
  const baselineExecP50 = percentile(baselineOk.map((s) => s.execSec), 0.5);

  // Consecutive failure streak on default branch (or all branches if branch unset).
  const defaultRuns = sorted.filter((s) => !s.branch || !s.defaultBranch || s.branch === s.defaultBranch);
  let failureStreak = 0;
  for (let i = defaultRuns.length - 1; i >= 0; i--) {
    if (defaultRuns[i].conclusion === "failure") failureStreak++;
    else break;
  }

  const latest = sorted[sorted.length - 1] ?? null;
  const recentWindowAll = sorted.slice(-windowSize);
  const successCount = recentWindowAll.filter((s) => s.conclusion === "success").length;

  const rawAlerts = [];

  if (recentOk.length >= minSamples && execP50 !== null && execP50 > execBudgetSec) {
    rawAlerts.push({
      key: `repo:exec:${repo}`,
      scope: "repo",
      kind: "exec-budget",
      repo,
      message: `Active exec P50 is ${execP50}s (P90 ${execP90}s, n=${recentOk.length}), exceeding budget ${execBudgetSec}s (+${execP50 - execBudgetSec}s).`,
      url: latest?.url || "",
    });
  } else if (
    recentOk.length >= minSamples &&
    baselineOk.length >= minSamples &&
    execP50 !== null &&
    baselineExecP50 !== null &&
    execP50 >= Math.ceil(baselineExecP50 * stepFactor) &&
    (execP50 - baselineExecP50) >= stepMinDeltaSec
  ) {
    rawAlerts.push({
      key: `repo:step:${repo}`,
      scope: "repo",
      kind: "exec-step",
      repo,
      message: `Active exec P50 stepped from ${baselineExecP50}s to ${execP50}s (+${execP50 - baselineExecP50}s, n=${recentOk.length}).`,
      url: latest?.url || "",
    });
  }

  if (recentOk.length >= minSamples && queueP90 !== null && queueP90 > queueBudgetSec) {
    rawAlerts.push({
      key: "pool:queue",
      scope: "pool",
      kind: "pool-queue",
      repo,
      message: `Runner queue P90 on ${repo} reached ${queueP90}s (P50 ${queueP50}s, n=${recentOk.length}), exceeding pool threshold ${queueBudgetSec}s.`,
      url: latest?.url || "",
    });
  }

  if (failureStreak >= maxConsecutiveFailures) {
    rawAlerts.push({
      key: `repo:fail:${repo}`,
      scope: "repo",
      kind: "failure-streak",
      repo,
      message: `${failureStreak} consecutive failures on ${repo} default branch (threshold ${maxConsecutiveFailures}).`,
      url: latest?.url || "",
    });
  }

  const actionable = [];
  const suppressed = [];
  const nextAlerts = { ...alertsState };
  for (const alert of rawAlerts) {
    const prevMs = parseTimestampMs(alertsState[alert.key]);
    if (prevMs !== null && (nowMs - prevMs) < cooldownMs) {
      suppressed.push({ ...alert, lastAlertedAt: alertsState[alert.key] });
    } else {
      actionable.push(alert);
      nextAlerts[alert.key] = nowIso;
    }
  }

  // Ratchet suggestion when comfortably below budget across a full window.
  let ratchetSuggestion = null;
  if (recentOk.length >= windowSize && execP50 !== null && execP50 <= Math.floor(execBudgetSec * 0.75)) {
    const suggested = Math.max(10, Math.ceil((execP50 * 1.2) / 5) * 5);
    if (suggested < execBudgetSec) {
      ratchetSuggestion = { currentBudgetSec: execBudgetSec, suggestedBudgetSec: suggested, execP50 };
    }
  }

  return {
    repo,
    tier: String(target.tier || "B"),
    samples: recentOk.length,
    totalRecent: recentWindowAll.length,
    successCount,
    execP50,
    execP90,
    wallP50,
    wallP90,
    queueP50,
    queueP90,
    baselineExecP50,
    execBudgetSec,
    queueBudgetSec,
    failureStreak,
    latestUrl: latest?.url || "",
    latestCreatedAt: latest?.createdAt || "",
    actionable,
    suppressed,
    ratchetSuggestion,
    nextAlerts,
  };
}

/**
 * Pure: evaluate a full fleet of product targets, deduplicating pool-level
 * queue alerts into a single fleet-wide `pool:queue` incident so runner
 * congestion never fans out into N duplicate repo dispatches.
 */
export function evaluateFleet(targets, samplesByRepo, alertsState = {}, options = {}) {
  const results = [];
  const repoAlerts = [];
  const poolQueueOffenders = [];
  let nextAlerts = { ...alertsState };

  for (const target of targets) {
    const repoSamples = Array.isArray(samplesByRepo)
      ? samplesByRepo
      : (samplesByRepo?.[target.repo] ?? []);
    const res = evaluateTarget(target, repoSamples, nextAlerts, options);
    results.push(res);
    for (const a of res.actionable) {
      if (a.scope === "pool") {
        poolQueueOffenders.push(a);
      } else {
        repoAlerts.push(a);
        nextAlerts[a.key] = options.nowIso ?? new Date().toISOString();
      }
    }
  }

  const fleetAlerts = [...repoAlerts];
  if (poolQueueOffenders.length > 0) {
    const worst = poolQueueOffenders[0];
    fleetAlerts.push({
      key: "pool:queue",
      scope: "pool",
      kind: "pool-queue",
      repos: poolQueueOffenders.map((a) => a.repo),
      message: `Shared runner queue congestion affected ${poolQueueOffenders.length} repo(s): ${poolQueueOffenders.map((a) => a.repo).join(", ")}. ${worst.message}`,
      url: worst.url,
    });
    nextAlerts["pool:queue"] = options.nowIso ?? new Date().toISOString();
  }

  return {
    generatedAt: options.nowIso ?? new Date().toISOString(),
    results,
    alerts: fleetAlerts,
    nextAlerts,
  };
}

function fmtSec(v) {
  return Number.isFinite(v) ? `${v}s` : "-";
}

/** Pure: render a concise cross-repo Markdown dashboard table. */
export function renderMarkdownReport(fleetResult) {
  const lines = [
    "| Repo | Tier | OK | Exec P50 / P90 | Budget | Queue P50 / P90 | Wall P50 / P90 | Streak | Status |",
    "| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | --- |",
  ];
  for (const r of fleetResult.results) {
    const statusParts = [];
    if (r.actionable.some((a) => a.kind === "failure-streak")) statusParts.push(`FAIL x${r.failureStreak}`);
    if (r.actionable.some((a) => a.kind === "exec-budget" || a.kind === "exec-step")) statusParts.push("EXEC OVER");
    if (r.actionable.some((a) => a.kind === "pool-queue")) statusParts.push("QUEUE HIGH");
    if (statusParts.length === 0 && r.suppressed.length > 0) statusParts.push("COOLDOWN");
    if (statusParts.length === 0) statusParts.push(r.samples > 0 ? "OK" : "NO DATA");
    lines.push(
      `| \`${r.repo}\` | ${r.tier} | ${r.successCount}/${r.totalRecent} | ${fmtSec(r.execP50)} / ${fmtSec(r.execP90)} | ${r.execBudgetSec}s | ${fmtSec(r.queueP50)} / ${fmtSec(r.queueP90)} | ${fmtSec(r.wallP50)} / ${fmtSec(r.wallP90)} | ${r.failureStreak} | ${statusParts.join(", ")} |`,
    );
  }
  return lines.join("\n");
}
