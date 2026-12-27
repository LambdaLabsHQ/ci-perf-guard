#!/usr/bin/env node
// Zero-dependency CLI for cross-repo CI/CD performance auditing and budget evaluation.
//
// Usage:
//   ci-perf-guard audit --config targets.json [--limit 20] [--jobs] [--format md|json]
//   ci-perf-guard evaluate --config targets.json --input samples.json [--format md|json]
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import process from "node:process";
import {
  evaluateFleet,
  renderMarkdownReport,
  summarizeWorkflowRun,
} from "./core.mjs";

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

function ghJson(ghArgs) {
  const out = execFileSync("gh", ghArgs, {
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(out);
}

function fetchTargetSamples(target, { limit = 20, includeJobs = false } = {}) {
  const workflows = Array.isArray(target.workflows) && target.workflows.length > 0 ? target.workflows : [null];
  const raw = [];
  for (const wf of workflows) {
    const ghArgs = [
      "run", "list",
      "-R", target.repo,
      "--limit", String(limit),
      "--json", "databaseId,workflowName,event,status,conclusion,createdAt,startedAt,updatedAt,headBranch,url",
    ];
    if (wf) ghArgs.push("-w", wf);
    try {
      raw.push(...ghJson(ghArgs));
    } catch {
      // Fallback to unfiltered run list if workflow name does not match a file/name filter.
      if (wf) {
        const all = ghJson([
          "run", "list",
          "-R", target.repo,
          "--limit", String(limit * 2),
          "--json", "databaseId,workflowName,event,status,conclusion,createdAt,startedAt,updatedAt,headBranch,url",
        ]);
        raw.push(...all.filter((r) => r.workflowName === wf));
      }
    }
  }
  const samples = [];
  for (const r of raw) {
    if (r.status !== "completed") continue;
    if (r.conclusion !== "success" && r.conclusion !== "failure") continue;
    if (Array.isArray(target.workflows) && target.workflows.length > 0 && !target.workflows.includes(r.workflowName)) {
      continue;
    }
    let jobs = null;
    if (includeJobs && r.conclusion === "success") {
      try {
        const detail = ghJson(["api", `repos/${target.repo}/actions/runs/${r.databaseId}/jobs?per_page=100`]);
        jobs = Array.isArray(detail.jobs) ? detail.jobs : null;
      } catch {
        jobs = null;
      }
    }
    const summarized = summarizeWorkflowRun(
      {
        id: r.databaseId,
        name: r.workflowName,
        event: r.event,
        head_branch: r.headBranch,
        conclusion: r.conclusion,
        created_at: r.createdAt,
        run_started_at: r.startedAt || r.createdAt,
        updated_at: r.updatedAt,
        html_url: r.url,
      },
      jobs,
      { repo: target.repo, defaultBranch: target.defaultBranch || "main" },
    );
    if (summarized) samples.push(summarized);
  }
  return samples;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0] || "help";
  if (cmd === "help" || args.help) {
    console.log([
      "ci-perf-guard — Cross-repo CI/CD performance guard",
      "",
      "Commands:",
      "  audit    --config <targets.json> [--limit 20] [--jobs] [--format md|json] [--fail-on-breach]",
      "  evaluate --config <targets.json> --input <samples.json> [--format md|json] [--fail-on-breach]",
    ].join("\n"));
    return;
  }

  if (!args.config) {
    console.error("Missing required --config <targets.json>");
    process.exit(2);
  }
  const config = JSON.parse(fs.readFileSync(args.config, "utf8"));
  const targets = Array.isArray(config) ? config : config.targets;
  if (!Array.isArray(targets)) {
    console.error("Config must be an array of targets or { targets: [...] }");
    process.exit(2);
  }

  let samplesByRepo = {};
  if (cmd === "audit") {
    const limit = Number(args.limit) || 20;
    const includeJobs = Boolean(args.jobs);
    for (const target of targets) {
      samplesByRepo[target.repo] = fetchTargetSamples(target, { limit, includeJobs });
    }
  } else if (cmd === "evaluate") {
    if (!args.input) {
      console.error("Missing required --input <samples.json>");
      process.exit(2);
    }
    samplesByRepo = JSON.parse(fs.readFileSync(args.input, "utf8"));
  } else {
    console.error(`Unknown command: ${cmd}`);
    process.exit(2);
  }

  const result = evaluateFleet(targets, samplesByRepo, config.alerts || {});
  if (args.format === "json") {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(renderMarkdownReport(result));
    if (result.alerts.length > 0) {
      console.log("\n### Actionable alerts");
      for (const a of result.alerts) {
        console.log(`- [${a.key}] ${a.message}${a.url ? ` (${a.url})` : ""}`);
      }
    }
  }

  if (args["fail-on-breach"] && result.alerts.length > 0) {
    process.exit(1);
  }
}

main();
