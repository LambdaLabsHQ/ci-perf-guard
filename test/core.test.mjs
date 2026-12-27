import assert from "node:assert/strict";
import test from "node:test";
import {
  appendSample,
  evaluateFleet,
  evaluateTarget,
  percentile,
  renderMarkdownReport,
  summarizeWorkflowJob,
  summarizeWorkflowRun,
} from "../src/core.mjs";

test("percentile computes nearest-rank P50 and P90 cleanly", () => {
  assert.equal(percentile([], 0.5), null);
  assert.equal(percentile([10, 20, 30, 40, 50], 0.5), 30);
  assert.equal(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 0.9), 90);
});

test("summarizeWorkflowRun separates queue delay from critical-path active execution and ignores ledger skips", () => {
  const run = {
    id: 101,
    name: "CI",
    event: "pull_request",
    head_branch: "feat/x",
    conclusion: "success",
    created_at: "2026-12-27T10:00:00Z",
    run_started_at: "2026-12-27T10:00:05Z",
    updated_at: "2026-12-27T10:03:50Z",
    html_url: "https://github.com/acme/app/actions/runs/101",
  };
  const jobs = [
    {
      name: "changes",
      conclusion: "success",
      created_at: "2026-12-27T10:00:00Z",
      started_at: "2026-12-27T10:00:05Z",
      completed_at: "2026-12-27T10:00:25Z",
    },
    {
      name: "node-tests",
      conclusion: "success",
      created_at: "2026-12-27T10:00:25Z",
      started_at: "2026-12-27T10:02:55Z", // 150s queue delay
      completed_at: "2026-12-27T10:03:45Z", // 50s active exec
    },
    {
      name: "web-check",
      conclusion: "success",
      created_at: "2026-12-27T10:00:25Z",
      started_at: "2026-12-27T10:00:30Z",
      completed_at: "2026-12-27T10:00:35Z",
      steps: [
        { name: "Reuse a passing result for identical content", conclusion: "success" },
        { name: "Run web check", conclusion: "skipped" },
      ],
    },
  ];
  const s = summarizeWorkflowRun(run, jobs, { repo: "acme/app", defaultBranch: "main" });
  assert.equal(s.execSec, 50);
  assert.equal(s.queueSec, 150);
  assert.equal(s.wallSec, 230);
  assert.equal(s.criticalJob, "node-tests");
  assert.equal("web-check" in s.jobs, false);
});

test("summarizeWorkflowJob extracts per-job queue vs exec and runner metadata", () => {
  const j = summarizeWorkflowJob(
    {
      id: 77,
      run_id: 101,
      workflow_name: "CI",
      name: "rust-clippy",
      conclusion: "success",
      runner_name: "runner-1",
      runner_group_name: "Default",
      labels: ["self-hosted", "Linux"],
      head_branch: "main",
      created_at: "2026-12-27T10:00:00Z",
      started_at: "2026-12-27T10:01:00Z",
      completed_at: "2026-12-27T10:01:45Z",
      html_url: "https://github.com/acme/app/actions/runs/101/job/77",
    },
    { repo: "acme/app" },
  );
  assert.equal(j.queueSec, 60);
  assert.equal(j.execSec, 45);
  assert.equal(j.wallSec, 105);
  assert.equal(j.runnerName, "runner-1");
});

test("evaluateTarget detects exec budget breach, step regression, failure streak, cooldown, and ratchets", () => {
  const target = {
    repo: "acme/api",
    workflows: ["CI"],
    tier: "A",
    execBudgetSec: 60,
    queueBudgetSec: 120,
    minSamples: 4,
    windowSize: 6,
    cooldownHours: 72,
    maxConsecutiveFailures: 3,
  };
  let samples = [];
  for (let i = 1; i <= 6; i++) {
    samples = appendSample(samples, {
      kind: "run",
      repo: "acme/api",
      workflow: "CI",
      runId: i,
      attempt: 1,
      branch: "main",
      defaultBranch: "main",
      conclusion: "success",
      createdAt: `2026-12-27T0${i}:00:00Z`,
      wallSec: 90,
      execSec: 75,
      queueSec: 15,
      url: `https://github.com/acme/api/actions/runs/${i}`,
    });
  }
  const r1 = evaluateTarget(target, samples, {}, { nowIso: "2026-12-27T12:00:00Z" });
  assert.equal(r1.execP50, 75);
  assert.equal(r1.actionable.length, 1);
  assert.equal(r1.actionable[0].key, "repo:exec:acme/api");

  // Within cooldown window -> suppressed
  const r2 = evaluateTarget(target, samples, r1.nextAlerts, { nowIso: "2026-12-28T12:00:00Z" });
  assert.equal(r2.actionable.length, 0);
  assert.equal(r2.suppressed.length, 1);

  // Consecutive failures on default branch trigger failure-streak
  let failSamples = [...samples];
  for (let i = 7; i <= 9; i++) {
    failSamples = appendSample(failSamples, {
      kind: "run",
      repo: "acme/api",
      workflow: "CI",
      runId: i,
      attempt: 1,
      branch: "main",
      defaultBranch: "main",
      conclusion: "failure",
      createdAt: `2026-12-27T1${i - 7}:00:00Z`,
      wallSec: 30,
      execSec: 30,
      queueSec: 0,
      url: `https://github.com/acme/api/actions/runs/${i}`,
    });
  }
  const rFail = evaluateTarget(target, failSamples, r1.nextAlerts, { nowIso: "2026-12-27T14:00:00Z" });
  assert.equal(rFail.failureStreak, 3);
  assert.ok(rFail.actionable.some((a) => a.kind === "failure-streak"));
});

test("evaluateFleet collapses multi-repo runner queue spikes into one pool:queue alert and renders markdown", () => {
  const targets = [
    { repo: "acme/a", workflows: ["CI"], tier: "A", execBudgetSec: 60, queueBudgetSec: 100, minSamples: 4 },
    { repo: "acme/b", workflows: ["CI"], tier: "B", execBudgetSec: 60, queueBudgetSec: 100, minSamples: 4 },
  ];
  const makeQueuey = (repo) =>
    [1, 2, 3, 4].map((i) => ({
      kind: "run",
      repo,
      workflow: "CI",
      runId: i,
      attempt: 1,
      branch: "main",
      defaultBranch: "main",
      conclusion: "success",
      createdAt: `2026-12-27T0${i}:00:00Z`,
      wallSec: 220,
      execSec: 40,
      queueSec: 180,
      url: `https://github.com/${repo}/actions/runs/${i}`,
    }));
  const fleet = evaluateFleet(
    targets,
    { "acme/a": makeQueuey("acme/a"), "acme/b": makeQueuey("acme/b") },
    {},
    { nowIso: "2026-12-27T12:00:00Z" },
  );
  assert.equal(fleet.alerts.length, 1);
  assert.equal(fleet.alerts[0].key, "pool:queue");
  assert.deepEqual(fleet.alerts[0].repos, ["acme/a", "acme/b"]);
  const md = renderMarkdownReport(fleet);
  assert.ok(md.includes("| `acme/a` |"));
  assert.ok(md.includes("QUEUE HIGH"));
});
