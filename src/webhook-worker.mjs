// Zero-polling GitHub webhook collector & Cloudflare Worker / Fetch handler.
//
// Receives signed GitHub `workflow_job` and `workflow_run` webhooks, extracts
// queue delay vs active execution seconds with zero GitHub REST API calls,
// maintains bounded ring buffers per repository, and serves live fleet reports.
import {
  appendSample,
  evaluateFleet,
  renderMarkdownReport,
  summarizeWorkflowJob,
  summarizeWorkflowRun,
} from "./core.mjs";

const MAX_BODY_BYTES = 512 * 1024;

function hexFromBytes(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const ab = enc.encode(String(a || ""));
  const bb = enc.encode(String(b || ""));
  if (ab.length !== bb.length || ab.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

export async function verifyGitHubSignature(secret, rawBody, signatureHeader) {
  if (!secret || typeof signatureHeader !== "string" || !signatureHeader.startsWith("sha256=")) {
    return false;
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody));
  const expected = `sha256=${hexFromBytes(new Uint8Array(mac))}`;
  return timingSafeEqual(expected, signatureHeader.trim());
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function isBearerAuthorized(request, expectedToken) {
  if (!expectedToken) return false;
  const auth = request.headers.get("authorization") || "";
  if (!auth.startsWith("Bearer ")) return false;
  return timingSafeEqual(auth.slice(7).trim(), expectedToken);
}

/**
 * Pure stateful store wrapper usable inside a Cloudflare Durable Object or
 * standalone Node/edge runtime.
 */
export class CiPerfCollector {
  constructor({ maxSamplesPerRepo = 120 } = {}) {
    this.maxSamplesPerRepo = maxSamplesPerRepo;
    this.runsByRepo = new Map();
    this.jobsByRepo = new Map();
    this.alerts = {};
    this.targets = [];
  }

  ingestGitHubEvent(event, payload) {
    const repo = String(payload?.repository?.full_name || "");
    const defaultBranch = String(payload?.repository?.default_branch || "main");
    if (!repo) return { accepted: false, reason: "missing_repository" };

    if (event === "workflow_run" && payload?.action === "completed") {
      const sample = summarizeWorkflowRun(payload.workflow_run, null, {
        repo,
        workflow: payload?.workflow?.name || payload?.workflow_run?.name || "",
        defaultBranch,
      });
      if (!sample) return { accepted: false, reason: "ignored_conclusion" };
      const prev = this.runsByRepo.get(repo) || [];
      this.runsByRepo.set(repo, appendSample(prev, sample, this.maxSamplesPerRepo));
      return { accepted: true, kind: "workflow_run", repo, sample };
    }

    if (event === "workflow_job" && payload?.action === "completed") {
      const sample = summarizeWorkflowJob(payload.workflow_job, {
        repo,
        workflow: payload?.workflow_job?.workflow_name || "",
      });
      if (!sample) return { accepted: false, reason: "ignored_conclusion" };
      const prev = this.jobsByRepo.get(repo) || [];
      this.jobsByRepo.set(repo, appendSample(prev, sample, this.maxSamplesPerRepo));
      return { accepted: true, kind: "workflow_job", repo, sample };
    }

    return { accepted: false, reason: "ignored_event" };
  }

  evaluate(targets = this.targets, { nowIso = new Date().toISOString() } = {}) {
    const samplesByRepo = {};
    for (const [repo, list] of this.runsByRepo.entries()) {
      samplesByRepo[repo] = list;
    }
    const result = evaluateFleet(targets, samplesByRepo, this.alerts, { nowIso });
    this.alerts = result.nextAlerts;
    return result;
  }

  snapshot() {
    return {
      repos: [...new Set([...this.runsByRepo.keys(), ...this.jobsByRepo.keys()])].sort(),
      runCounts: Object.fromEntries([...this.runsByRepo.entries()].map(([k, v]) => [k, v.length])),
      jobCounts: Object.fromEntries([...this.jobsByRepo.entries()].map(([k, v]) => [k, v.length])),
      targets: this.targets,
      alerts: this.alerts,
    };
  }
}

export function createFetchHandler(collector = new CiPerfCollector()) {
  return async function fetch(request, env = {}) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse({ ok: true, service: "ci-perf-guard" });
    }

    if (request.method === "POST" && url.pathname === "/webhook/github") {
      const rawBody = await request.text();
      if (rawBody.length > MAX_BODY_BYTES) {
        return jsonResponse({ error: "payload_too_large" }, 413);
      }
      const sig = request.headers.get("x-hub-signature-256") || "";
      const valid = await verifyGitHubSignature(env.GITHUB_WEBHOOK_SECRET, rawBody, sig);
      if (!valid) {
        return jsonResponse({ error: "invalid_signature" }, 401);
      }
      let payload;
      try {
        payload = JSON.parse(rawBody);
      } catch {
        return jsonResponse({ error: "invalid_json" }, 400);
      }
      const event = request.headers.get("x-github-event") || "unknown";
      const result = collector.ingestGitHubEvent(event, payload);
      return jsonResponse({ ok: true, ...result });
    }

    if (!isBearerAuthorized(request, env.READ_TOKEN)) {
      return jsonResponse({ error: "unauthorized" }, 401);
    }

    if (request.method === "POST" && url.pathname === "/targets") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: "invalid_json" }, 400);
      }
      const targets = Array.isArray(body) ? body : body?.targets;
      if (!Array.isArray(targets)) {
        return jsonResponse({ error: "invalid_targets" }, 400);
      }
      collector.targets = targets;
      return jsonResponse({ ok: true, count: targets.length });
    }

    if (request.method === "GET" && url.pathname === "/status") {
      return jsonResponse({ ok: true, ...collector.snapshot() });
    }

    if (request.method === "GET" && url.pathname === "/report") {
      const report = collector.evaluate();
      if (url.searchParams.get("format") === "md") {
        return new Response(renderMarkdownReport(report), {
          status: 200,
          headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store" },
        });
      }
      return jsonResponse({ ok: true, ...report });
    }

    return jsonResponse({ error: "not_found" }, 404);
  };
}

export default { fetch: createFetchHandler() };
