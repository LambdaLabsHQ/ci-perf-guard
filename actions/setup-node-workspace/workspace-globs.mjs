#!/usr/bin/env node
// Pure helper to discover normalized workspace parent globs from explicit input,
// pnpm-workspace.yaml, or package.json#workspaces. Prints one safe relative
// glob per line (without leading "./" or "/").
import fs from "node:fs";
import path from "node:path";

function sanitizeGlob(raw) {
  let g = String(raw || "").trim();
  g = g.replace(/^['"]|['"]$/g, "").trim();
  if (!g || g.startsWith("!")) return null;
  g = g.replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!g || g === "." || g.includes("..")) return null;
  return g;
}

function parsePnpmWorkspaceYaml(text) {
  const globs = [];
  let inPackages = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "");
    if (!inPackages) {
      if (/^\s*packages\s*:\s*$/.test(line)) {
        inPackages = true;
      }
      continue;
    }
    if (/^\S/.test(line) && line.trim() !== "") {
      break;
    }
    const match = line.match(/^\s*-\s*(.+?)\s*$/);
    if (match) {
      const cleaned = sanitizeGlob(match[1]);
      if (cleaned) globs.push(cleaned);
    }
  }
  return globs;
}

export function discoverWorkspaceGlobs(cwd = process.cwd(), explicit = "") {
  const result = new Set();
  if (explicit && explicit.trim()) {
    for (const token of explicit.trim().split(/\s+/)) {
      const cleaned = sanitizeGlob(token);
      if (cleaned) result.add(cleaned);
    }
    return [...result].sort();
  }

  const pnpmWsPath = path.join(cwd, "pnpm-workspace.yaml");
  if (fs.existsSync(pnpmWsPath)) {
    try {
      for (const g of parsePnpmWorkspaceYaml(fs.readFileSync(pnpmWsPath, "utf8"))) {
        result.add(g);
      }
    } catch {
      // ignore unreadable yaml; caller fails closed if needed
    }
  }

  const pkgPath = path.join(cwd, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const ws = Array.isArray(pkg.workspaces)
        ? pkg.workspaces
        : Array.isArray(pkg.workspaces?.packages)
          ? pkg.workspaces.packages
          : [];
      for (const item of ws) {
        const cleaned = sanitizeGlob(item);
        if (cleaned) result.add(cleaned);
      }
    } catch {
      // ignore malformed package.json
    }
  }

  return [...result].sort();
}

export function detectPnpmVersion(cwd = process.cwd(), explicit = "") {
  if (explicit && explicit.trim()) return explicit.trim();
  const pkgPath = path.join(cwd, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const match = String(pkg.packageManager || "").match(/^pnpm@([0-9]+\.[0-9]+\.[0-9]+(?:[-+][^+\s]+)?)/);
      if (match) return match[1];
    } catch {
      // fallback below
    }
  }
  return "11.3.0";
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cmd = process.argv[2] || "globs";
  if (cmd === "pnpm-version") {
    process.stdout.write(`${detectPnpmVersion(process.cwd(), process.env.PNPM_VERSION || "")}\n`);
  } else {
    for (const g of discoverWorkspaceGlobs(process.cwd(), process.env.WORKSPACE_GLOBS || "")) {
      process.stdout.write(`${g}\n`);
    }
  }
}
