import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { CiPerfCollector, createFetchHandler, verifyGitHubSignature } from "../src/webhook-worker.mjs";

function sign(secret, body) {
  return `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;
}

test("verifyGitHubSignature accepts valid HMAC-SHA256 and rejects tampered payloads", async () => {
  const secret = "test-webhook-secret";
  const body = JSON.stringify({ hello: "world" });
  const sig = sign(secret, body);
  assert.equal(await verifyGitHubSignature(secret, body, sig), true);
  assert.equal(await verifyGitHubSignature(secret, `${body} `, sig), false);
  assert.equal(await verifyGitHubSignature(secret, body, "sha256=deadbeef"), false);
});

test("webhook worker ingests signed workflow_run & workflow_job events and serves report", async () => {
  const collector = new CiPerfCollector();
  const fetch = createFetchHandler(collector);
  const env = { GITHUB_WEBHOOK_SECRET: "sec-123", READ_TOKEN: "tok-456" };

  // Health endpoint is public
  const health = await fetch(new Request("https://ci-perf.test/health"), env);
  assert.equal(health.status, 200);

  // Invalid webhook signature is rejected
  const bad = await fetch(
    new Request("https://ci-perf.test/webhook/github", {
      method: "POST",
      headers: { "x-github-event": "workflow_run", "x-hub-signature-256": "sha256=bad" },
      body: "{}",
    }),
    env,
  );
  assert.equal(bad.status, 401);

  // Register targets
  const setTargets = await fetch(
    new Request("https://ci-perf.test/targets", {
      method: "POST",
      headers: { authorization: "Bearer tok-456", "content-type": "application/json" },
      body: JSON.stringify([{ repo: "acme/web", workflows: ["CI"], tier: "A", execBudgetSec: 50, minSamples: 1 }]),
    }),
    env,
  );
  assert.equal(setTargets.status, 200);

  // Ingest signed workflow_run
  const runBody = JSON.stringify({
    action: "completed",
    repository: { full_name: "acme/web", default_branch: "main" },
    workflow: { name: "CI" },
    workflow_run: {
      id: 42,
      run_attempt: 1,
      event: "pull_request",
      head_branch: "main",
      conclusion: "success",
      created_at: "2026-12-27T10:00:00Z",
      run_started_at: "2026-12-27T10:00:10Z",
      updated_at: "2026-12-27T10:01:30Z",
      html_url: "https://github.com/acme/web/actions/runs/42",
    },
  });
  const okRun = await fetch(
    new Request("https://ci-perf.test/webhook/github", {
      method: "POST",
      headers: { "x-github-event": "workflow_run", "x-hub-signature-256": sign(env.GITHUB_WEBHOOK_SECRET, runBody) },
      body: runBody,
    }),
    env,
  );
  assert.equal(okRun.status, 200);
  const runJson = await okRun.json();
  assert.equal(runJson.sample.queueSec, 10);
  assert.equal(runJson.sample.execSec, 80);

  // Report detects exec budget breach (80s > 50s)
  const reportRes = await fetch(
    new Request("https://ci-perf.test/report", {
      headers: { authorization: "Bearer tok-456" },
    }),
    env,
  );
  assert.equal(reportRes.status, 200);
  const report = await reportRes.json();
  assert.equal(report.results[0].execP50, 80);
  assert.equal(report.alerts[0].key, "repo:exec:acme/web");
});
