# ci-perf-guard

**Zero-polling, parameterized CI/CD performance monitoring across repositories** — with pure-functional evaluation, signed GitHub webhook ingestion, an optional reusable workflow, and open-source [Norn](https://norn-lang.org) coordination libraries.

## Why

Copying per-repo CI budget workflows into every repository breaks down as soon as you manage more than one or two repos:

1. **Maintenance multiplies by N**: changing timing math, partial-rerun rules, or thresholds requires editing N repos.
2. **Runner contention looks like code regression**: on shared self-hosted runner pools, queue spikes trigger simultaneous false-positive alerts across every repo.
3. **High-frequency sliding windows fail on low-frequency repos**: a 20-run window refreshes in hours on a busy monorepo but spans weeks on smaller sites.
4. **Polling burns GitHub API quota & runner slots**: running extra CI budget jobs after every PR steals scarce self-hosted slots and hits shared REST rate limits.

`ci-perf-guard` solves all four from a single parameterized source of truth:

- **Separates queue delay from active execution**: tracks `queueSec` (runner wait) separately from `execSec` (actual build/test time). Pool saturation routes to infrastructure (`pool:queue`); repo execution regressions route to the owning repo (`repo:exec:<workflow>`).
- **Webhook-first (0 API polling, 0 extra runner slots)**: consumes GitHub `workflow_run` / `workflow_job` completion webhooks directly.
- **Pure-functional evaluation**: supports sliding-window P50/P90 budgets, low-frequency baseline step regression, consecutive default-branch failure streaks, per-root-cause cooldowns, and budget ratchet suggestions.
- **Norn-native coordination**: ships `norn 1 lib CiPerf` + `norn 1 run ci-perf` using `Holds`, `Events`, pure `scan`, and `forEach(~each=Latest, ~per=...)` single-flight cooldowns — **0 Agent Runs while healthy**.

## What is included

| Path | Purpose |
| --- | --- |
| `src/core.mjs` | Zero-dependency pure functional engine (`summarizeWorkflowRun`, `summarizeWorkflowJob`, `evaluateTarget`, `evaluateFleet`, `renderMarkdownReport`). |
| `src/webhook-worker.mjs` | Zero-dependency Fetch / Cloudflare Worker receiving HMAC-SHA256 verified GitHub `workflow_job` & `workflow_run` webhooks and serving `/report` (JSON or Markdown) & `/status`. |
| `src/cli.mjs` | CLI (`ci-perf-guard audit` / `ci-perf-guard evaluate`) for cross-repo audits and local evaluation. |
| `norn/ci_perf.norn` | Pure Norn 1 library (`norn 1 lib CiPerf`) with `CiPerf.target`, pure `scan` sliding-window/step/streak evaluator, and root-cause alert routing. |
| `norn/ci_perf_monitor.norn` | Parameterized Norn 1 program (`norn 1 run ci-perf`) that watches every Page declaring `norn 1 facts CiPerf.target`. |
| `.github/workflows/ci-perf-reusable.yml` | Optional parameterized GitHub Actions reusable workflow (`workflow_call`) for repos that want an Actions job summary. |
| `actions/setup-node-workspace/` | Reusable composite GitHub Action for fast, fail-closed `node_modules` preservation on persistent self-hosted runners (npm & pnpm, safe worktree clean, manifest + sentinel verification, clean-wipe recovery). |

## Quickstart

### 1. Run tests (Node >= 22, zero dependencies)

```sh
npm test
```

### 2. Audit multiple repos via CLI

Create a `targets.json`:

```json
{
  "targets": [
    {
      "repo": "acme/api",
      "workflows": ["CI"],
      "tier": "A",
      "execBudgetSec": 60,
      "queueBudgetSec": 180,
      "maxConsecutiveFailures": 3,
      "cooldownHours": 72
    },
    {
      "repo": "acme/marketing-site",
      "workflows": ["Check"],
      "tier": "B",
      "execBudgetSec": 45,
      "queueBudgetSec": 180,
      "maxConsecutiveFailures": 3,
      "cooldownHours": 72
    }
  ]
}
```

Run:

```sh
node src/cli.mjs audit --config targets.json --limit 20 --format md
```

Add `--jobs` to fetch per-job breakdown (`queueSec` vs `execSec` on the critical path) when auditing via `gh`.

### 3. Use with Norn & xMatrix (zero polling, zero extra servers)

1. Paste [`norn/ci_perf.norn`](norn/ci_perf.norn) into a Space Page as ```` ```norn 1 lib CiPerf ```` and [`norn/ci_perf_monitor.norn`](norn/ci_perf_monitor.norn) as ```` ```norn 1 run ci-perf ````.
2. On each product Page, declare a private facts block (kept inside your Space, never in public code):

````markdown
```norn 1 facts CiPerf.target
{
  repo: "acme/api",
  workflows: ["CI"],
  tier: "A",
  execBudgetSec: 60,
  queueBudgetSec: 180,
  minSamples: 6,
  windowSize: 20,
  stepFactorPct: 150,
  maxConsecutiveFailures: 3,
  cooldown: 72h,
  poolRepo: "acme/runner-fleet",
  notes: "Check cache hit rates and database fixture setup first."
}
```
````

### 4. Deploy standalone webhook collector (Cloudflare Worker / Fetch)

`src/webhook-worker.mjs` exports `{ fetch }` plus `createFetchHandler` and `CiPerfCollector`. Configure secrets `GITHUB_WEBHOOK_SECRET` and `READ_TOKEN`, point your GitHub App / org webhook (`workflow_run`, `workflow_job`) at `POST /webhook/github`, push targets to `POST /targets`, and read `GET /report?format=md`.

### 5. Optional GitHub Reusable Workflow & Node Workspace Action

```yaml
jobs:
  ci-perf:
    uses: LambdaLabsHQ/ci-perf-guard/.github/workflows/ci-perf-reusable.yml@main
    with:
      workflow-name: CI
      exec-budget-sec: 60
      queue-budget-sec: 180
```

To eliminate repeated cold `npm ci` / `pnpm install` across persistent self-hosted runners while keeping worktrees fail-closed clean:

```yaml
steps:
  - uses: LambdaLabsHQ/ci-perf-guard/actions/setup-node-workspace@main
    with:
      node-version: "22"
```

## License

[Apache-2.0](LICENSE)
