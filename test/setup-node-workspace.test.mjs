import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { discoverWorkspaceGlobs, detectPnpmVersion } from "../actions/setup-node-workspace/workspace-globs.mjs";

const ACTION_DIR = path.resolve("actions/setup-node-workspace");
const CLEAN_SCRIPT = path.join(ACTION_DIR, "clean-worktree.sh");
const INSTALL_SCRIPT = path.join(ACTION_DIR, "install-deps.sh");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runBash(script, cwd, env = {}) {
  return execFileSync("bash", [script], {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

function makeFakeNpmBin(dir, { failOnceFlagPath = "" } = {}) {
  const binDir = path.join(dir, "fake-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const logFile = path.join(dir, "npm-invocations.log");
  const npmPath = path.join(binDir, "npm");
  const script = `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "--version" ]; then
  echo "10.9.0"
  exit 0
fi
echo "\$*" >> "${logFile}"
if [ -n "${failOnceFlagPath}" ] && [ -f "${failOnceFlagPath}" ]; then
  rm -f "${failOnceFlagPath}"
  exit 1
fi
rm -rf node_modules
mkdir -p node_modules/fake-pkg node_modules/.bin
printf '{"name":"fake-pkg","version":"1.0.0"}\n' > node_modules/fake-pkg/package.json
printf '#!/usr/bin/env bash\necho ok\n' > node_modules/.bin/fake-cli
chmod +x node_modules/.bin/fake-cli
printf '{"lockfileVersion":3}\n' > node_modules/.package-lock.json
`;
  fs.writeFileSync(npmPath, script, { mode: 0o755 });
  return { binDir, logFile };
}

describe("workspace-globs helper", () => {
  it("discovers globs from pnpm-workspace.yaml and package.json and ignores negations/traversal", () => {
    const tmp = makeTempDir("ci-ws-globs-");
    try {
      fs.writeFileSync(
        path.join(tmp, "pnpm-workspace.yaml"),
        "packages:\n  - 'apps/*'\n  - packages/*\n  - '!packages/ignored'\n  - '../escape'\n",
      );
      fs.writeFileSync(
        path.join(tmp, "package.json"),
        JSON.stringify({ packageManager: "pnpm@11.3.0", workspaces: ["workers/*", "./libs/*"] }),
      );
      assert.deepEqual(discoverWorkspaceGlobs(tmp), ["apps/*", "libs/*", "packages/*", "workers/*"]);
      assert.deepEqual(discoverWorkspaceGlobs(tmp, "custom/* ./extra/* ../bad"), ["custom/*", "extra/*"]);
      assert.equal(detectPnpmVersion(tmp), "11.3.0");
      assert.equal(detectPnpmVersion(tmp, "10.1.0"), "10.1.0");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("clean-worktree.sh", () => {
  it("preserves root and workspace node_modules, scrubs tool caches, deletes untracked artifacts, and prunes orphan workspace node_modules", () => {
    const tmp = makeTempDir("ci-clean-wt-");
    try {
      execFileSync("git", ["init", "-q"], { cwd: tmp });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmp });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: tmp });

      fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ name: "root", workspaces: ["packages/*"] }));
      fs.mkdirSync(path.join(tmp, "packages/kept"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "packages/kept/package.json"), JSON.stringify({ name: "kept" }));
      execFileSync("git", ["add", "."], { cwd: tmp });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: tmp });

      // Untracked build artifacts (should be deleted)
      fs.mkdirSync(path.join(tmp, "dist"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "dist/bundle.js"), "console.log(1);");
      fs.writeFileSync(path.join(tmp, "stray.tmp"), "junk");

      // Preserved node_modules + mutable tool caches (caches scrubbed, packages kept)
      fs.mkdirSync(path.join(tmp, "node_modules/pkg-a"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "node_modules/pkg-a/index.js"), "module.exports = 1;");
      fs.mkdirSync(path.join(tmp, "node_modules/.vite"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "node_modules/.vite/stale"), "stale");
      fs.mkdirSync(path.join(tmp, "node_modules/.cache"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "node_modules/.cache/stale"), "stale");

      // Kept workspace node_modules
      fs.mkdirSync(path.join(tmp, "packages/kept/node_modules/sub"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "packages/kept/node_modules/sub/index.js"), "1");
      fs.mkdirSync(path.join(tmp, "packages/kept/node_modules/.astro"), { recursive: true });

      // Orphan workspace node_modules (parent has no package.json -> must be pruned)
      fs.mkdirSync(path.join(tmp, "packages/orphan/node_modules/old"), { recursive: true });

      runBash(CLEAN_SCRIPT, tmp, { PRESERVE_NODE_MODULES: "true" });

      assert.equal(fs.existsSync(path.join(tmp, "dist")), false);
      assert.equal(fs.existsSync(path.join(tmp, "stray.tmp")), false);
      assert.equal(fs.existsSync(path.join(tmp, "node_modules/pkg-a/index.js")), true);
      assert.equal(fs.existsSync(path.join(tmp, "node_modules/.vite")), false);
      assert.equal(fs.existsSync(path.join(tmp, "node_modules/.cache")), false);
      assert.equal(fs.existsSync(path.join(tmp, "packages/kept/node_modules/sub/index.js")), true);
      assert.equal(fs.existsSync(path.join(tmp, "packages/kept/node_modules/.astro")), false);
      assert.equal(fs.existsSync(path.join(tmp, "packages/orphan")), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("install-deps.sh fail-closed npm preservation", () => {
  it("cold-installs, skips on warm hit, and fails closed on lockfile drift, sentinel, or manifest corruption", () => {
    const tmp = makeTempDir("ci-install-npm-");
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo, { recursive: true });
    try {
      const { binDir, logFile } = makeFakeNpmBin(tmp);
      const ghOutput = path.join(tmp, "gh-out");
      const env = {
        PATH: `${binDir}:${process.env.PATH}`,
        PRESERVE_NODE_MODULES: "true",
        PACKAGE_MANAGER: "npm",
        RUNNER_ENV: "self-hosted",
        GITHUB_OUTPUT: ghOutput,
      };

      fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0" }));
      fs.writeFileSync(path.join(repo, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, rev: 1 }));

      // 1. Cold install
      runBash(INSTALL_SCRIPT, repo, env);
      assert.equal(fs.readFileSync(logFile, "utf8").trim().split("\n").length, 1);
      assert.equal(fs.existsSync(path.join(repo, "node_modules/.ci-nm-state")), true);
      assert.equal(fs.existsSync(path.join(repo, "node_modules/.ci-nm-manifest")), true);
      assert.equal(fs.existsSync(path.join(repo, "node_modules/.ci-nm-install.in-progress")), false);
      assert.match(fs.readFileSync(ghOutput, "utf8"), /cache-hit=false/);

      // 2. Warm hit: skips npm ci completely
      fs.writeFileSync(ghOutput, "");
      const out2 = runBash(INSTALL_SCRIPT, repo, env);
      assert.match(out2, /skipping install/);
      assert.equal(fs.readFileSync(logFile, "utf8").trim().split("\n").length, 1);
      assert.match(fs.readFileSync(ghOutput, "utf8"), /cache-hit=true/);

      // 3. Mutable cache folder inside node_modules does NOT invalidate manifest
      fs.mkdirSync(path.join(repo, "node_modules/.cache"), { recursive: true });
      fs.writeFileSync(path.join(repo, "node_modules/.cache/tmp"), "ok");
      runBash(INSTALL_SCRIPT, repo, env);
      assert.equal(fs.readFileSync(logFile, "utf8").trim().split("\n").length, 1);

      // 4. Deleting a package inside node_modules triggers fail-closed reinstall
      fs.rmSync(path.join(repo, "node_modules/fake-pkg"), { recursive: true, force: true });
      const out4 = runBash(INSTALL_SCRIPT, repo, env);
      assert.match(out4, /node_modules manifest mismatch/);
      assert.equal(fs.readFileSync(logFile, "utf8").trim().split("\n").length, 2);
      assert.equal(fs.existsSync(path.join(repo, "node_modules/fake-pkg/package.json")), true);

      // 5. Leftover .ci-nm-install.in-progress sentinel triggers fail-closed reinstall
      fs.writeFileSync(path.join(repo, "node_modules/.ci-nm-install.in-progress"), "");
      const out5 = runBash(INSTALL_SCRIPT, repo, env);
      assert.match(out5, /interrupted prior install sentinel/);
      assert.equal(fs.readFileSync(logFile, "utf8").trim().split("\n").length, 3);

      // 6. Lockfile change triggers fail-closed reinstall
      fs.writeFileSync(path.join(repo, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, rev: 2 }));
      const out6 = runBash(INSTALL_SCRIPT, repo, env);
      assert.match(out6, /lockfile, node, or config fingerprint changed/);
      assert.equal(fs.readFileSync(logFile, "utf8").trim().split("\n").length, 4);

      // 7. Subsequent run on new lockfile hits warm skip again
      runBash(INSTALL_SCRIPT, repo, env);
      assert.equal(fs.readFileSync(logFile, "utf8").trim().split("\n").length, 4);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("install-deps.sh fail-closed pnpm preservation and recovery", () => {
  it("reuses verified pnpm store, forces verify on lockfile drift, and recovers via clean wipe on failure", () => {
    const tmp = makeTempDir("ci-install-pnpm-");
    const repo = path.join(tmp, "repo");
    const pnpmCacheDir = path.join(tmp, "pnpm-bin-cache");
    const nodeMajor = process.versions.node.split(".")[0];
    const fakePnpmDir = path.join(pnpmCacheDir, `node${nodeMajor}-pnpm-11.3.0`, "bin");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(fakePnpmDir, { recursive: true });

    try {
      const logFile = path.join(tmp, "pnpm-invocations.log");
      const failFlag = path.join(tmp, "fail-next-pnpm");
      const pnpmBin = path.join(fakePnpmDir, "pnpm");
      fs.writeFileSync(
        pnpmBin,
        `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "--version" ]; then
  echo "11.3.0"
  exit 0
fi
echo "\$*" >> "${logFile}"
if [ -f "${failFlag}" ] && [ -d node_modules/.pnpm ]; then
  exit 1
fi
mkdir -p node_modules/.pnpm/pkg@1.0.0 packages/a/node_modules/pkg
printf 'ok\n' > node_modules/.pnpm/pkg@1.0.0/index.js
printf 'ok\n' > packages/a/node_modules/pkg/index.js
`,
        { mode: 0o755 },
      );

      fs.mkdirSync(path.join(repo, "packages/a"), { recursive: true });
      fs.writeFileSync(path.join(repo, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
      fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "root", packageManager: "pnpm@11.3.0" }));
      fs.writeFileSync(path.join(repo, "packages/a/package.json"), JSON.stringify({ name: "@demo/a" }));
      fs.writeFileSync(path.join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nrev: 1\n");

      const env = {
        PRESERVE_NODE_MODULES: "true",
        PACKAGE_MANAGER: "auto",
        RUNNER_ENV: "self-hosted",
        CI_PERF_GUARD_PNPM_BIN_DIR: pnpmCacheDir,
        INSTALL_RETRY_DELAY_SEC: "0",
      };

      // 1. Cold install
      runBash(INSTALL_SCRIPT, repo, env);
      assert.equal(fs.readFileSync(logFile, "utf8").trim().split("\n").length, 1);

      // 2. Warm hit skips pnpm completely
      const out2 = runBash(INSTALL_SCRIPT, repo, env);
      assert.match(out2, /preserved pnpm node_modules verified/);
      assert.equal(fs.readFileSync(logFile, "utf8").trim().split("\n").length, 1);

      // 3. Lockfile change preserves .pnpm store but passes optimistic-repeat-install=false
      fs.writeFileSync(path.join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nrev: 2\n");
      const out3 = runBash(INSTALL_SCRIPT, repo, env);
      assert.match(out3, /keeping verified \.pnpm store/);
      const lines3 = fs.readFileSync(logFile, "utf8").trim().split("\n");
      assert.equal(lines3.length, 2);
      assert.match(lines3[1], /--config\.optimistic-repeat-install=false/);

      // 4. Clean-wipe recovery when updating a preserved pnpm tree fails
      fs.writeFileSync(path.join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nrev: 3\n");
      fs.writeFileSync(failFlag, "1");
      runBash(INSTALL_SCRIPT, repo, env);
      const lines4 = fs.readFileSync(logFile, "utf8").trim().split("\n");
      assert.ok(lines4.length >= 4);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("bootstraps pnpm into an empty host cache cleanly under set -e without cleanup trap exit 1", () => {
    const tmp = makeTempDir("ci-install-pnpm-cold-");
    const repo = path.join(tmp, "repo");
    const pnpmCacheDir = path.join(tmp, "empty-pnpm-cache");
    const fakeBin = path.join(tmp, "fake-bin");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(fakeBin, { recursive: true });

    try {
      const fakeNpm = path.join(fakeBin, "npm");
      fs.writeFileSync(
        fakeNpm,
        `#!/usr/bin/env bash
set -euo pipefail
prefix=""
while [ \$# -gt 0 ]; do
  if [ "\$1" = "--prefix" ]; then prefix="\$2"; shift 2; else shift; fi
done
mkdir -p "\$prefix/bin"
cat > "\$prefix/bin/pnpm" <<'PNPM'
#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then echo "11.3.0"; exit 0; fi
mkdir -p node_modules/.pnpm/pkg@1.0.0
printf 'ok\n' > node_modules/.pnpm/pkg@1.0.0/index.js
PNPM
chmod +x "\$prefix/bin/pnpm"
`,
        { mode: 0o755 },
      );

      fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "root", packageManager: "pnpm@11.3.0" }));
      fs.writeFileSync(path.join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");

      runBash(INSTALL_SCRIPT, repo, {
        PATH: `${fakeBin}:${process.env.PATH}`,
        PRESERVE_NODE_MODULES: "true",
        PACKAGE_MANAGER: "pnpm",
        PNPM_VERSION: "11.3.0",
        RUNNER_ENV: "self-hosted",
        CI_PERF_GUARD_PNPM_BIN_DIR: pnpmCacheDir,
      });

      const nodeMajor = process.versions.node.split(".")[0];
      assert.equal(fs.existsSync(path.join(pnpmCacheDir, `node${nodeMajor}-pnpm-11.3.0`, "bin", "pnpm")), true);
      assert.equal(fs.existsSync(path.join(repo, "node_modules/.ci-nm-state")), true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
