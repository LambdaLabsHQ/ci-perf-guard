#!/usr/bin/env bash
# Computes fail-closed metadata manifests over preserved node_modules trees
# so silent deletions, corruptions, or partial installs cannot slip past the
# fast-path skip check.
#
# Usage:
#   bash manifest.sh npm
#   bash manifest.sh pnpm-vstore
#   bash manifest.sh pnpm-links
set -euo pipefail
shopt -s inherit_errexit 2>/dev/null || true

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mode="${1:-}"

if [ "$mode" != "npm" ] && [ "$mode" != "pnpm-vstore" ] && [ "$mode" != "pnpm-links" ]; then
  echo "Usage: $0 <npm|pnpm-vstore|pnpm-links>" >&2
  exit 2
fi

hash_stream() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 | awk '{print $1}'
  else
    node -e '
      const crypto = require("node:crypto");
      const h = crypto.createHash("sha256");
      process.stdin.on("data", c => h.update(c));
      process.stdin.on("end", () => console.log(h.digest("hex")));
    '
  fi
}

discover_ws_nm_dirs() {
  shopt -s nullglob
  local g matched nm_dir
  while IFS= read -r g; do
    [ -n "$g" ] || continue
    # shellcheck disable=SC2206
    matched=( $g/node_modules )
    for nm_dir in "${matched[@]}"; do
      [ -d "$nm_dir" ] && printf '%s\n' "$nm_dir"
    done
  done < <(node "$SCRIPT_DIR/workspace-globs.mjs" globs)
}

has_gnu_find=false
if find . -maxdepth 0 -printf '' >/dev/null 2>&1; then
  has_gnu_find=true
fi

if [ "$mode" = "pnpm-vstore" ]; then
  [ -d node_modules/.pnpm ] || { echo "missing node_modules/.pnpm" >&2; exit 1; }
  if [ "$has_gnu_find" = true ]; then
    find node_modules/.pnpm -mindepth 1 \
      \( -type d -printf 'd\t%P\t%m\n' -o -printf 'f\t%P\t%s\t%T@\t%m\t%l\n' \) \
      | LC_ALL=C sort \
      | hash_stream
    exit 0
  fi
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const crypto = require("node:crypto");
    const root = "node_modules/.pnpm";
    const lines = [];
    function walk(dir, rel) {
      for (const entry of fs.readdirSync(dir).sort()) {
        const full = path.join(dir, entry);
        const r = rel ? `${rel}/${entry}` : entry;
        const st = fs.lstatSync(full);
        if (st.isDirectory()) {
          lines.push(`d\t${r}\t${(st.mode & 0o777).toString(8)}`);
          walk(full, r);
        } else {
          const link = st.isSymbolicLink() ? fs.readlinkSync(full) : "";
          lines.push(`f\t${r}\t${st.size}\t${Math.trunc(st.mtimeMs)}\t${(st.mode & 0o777).toString(8)}\t${link}`);
        }
      }
    }
    walk(root, "");
    lines.sort();
    const h = crypto.createHash("sha256");
    h.update(lines.join("\n"));
    console.log(h.digest("hex"));
  '
  exit 0
fi

[ -d node_modules ] || { echo "missing node_modules" >&2; exit 1; }

ws_dirs=()
while IFS= read -r d; do
  [ -n "$d" ] && ws_dirs+=("$d")
done < <(discover_ws_nm_dirs)

if [ "$has_gnu_find" = true ]; then
  {
    find node_modules -mindepth 1 -maxdepth 2 \
      \( -path 'node_modules/.pnpm' -o -path 'node_modules/.cache' -o -path 'node_modules/.vite' -o -path 'node_modules/.vite-temp' -o -path 'node_modules/.astro' -o -path 'node_modules/.tmp' -o -path 'node_modules/.eslintcache' -o -path 'node_modules/.turbo' -o -path 'node_modules/.ci-nm-*' \) -prune \
      -o \( -type d -printf 'd\t%p\t%m\n' -o -printf 'f\t%p\t%s\t%T@\t%m\t%l\n' \) || exit 1
    if [ "${#ws_dirs[@]}" -gt 0 ]; then
      find "${ws_dirs[@]}" -mindepth 1 -maxdepth 2 \
        \( -name '.cache' -o -name '.vite' -o -name '.vite-temp' -o -name '.astro' -o -name '.tmp' -o -name '.eslintcache' -o -name '.turbo' \) -prune \
        -o \( -type d -printf 'd\t%p\t%m\n' -o -printf 'f\t%p\t%s\t%T@\t%m\t%l\n' \) || exit 1
    fi
  } | LC_ALL=C sort | hash_stream
  exit 0
fi

node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const crypto = require("node:crypto");
  const skip = new Set([".pnpm", ".cache", ".vite", ".vite-temp", ".astro", ".tmp", ".eslintcache", ".turbo"]);
  const roots = ["node_modules", ...process.argv.slice(1)];
  const lines = [];
  function walk(dir, depth) {
    if (depth > 2) return;
    for (const entry of fs.readdirSync(dir).sort()) {
      if (skip.has(entry) || entry.startsWith(".ci-nm-")) continue;
      const full = path.join(dir, entry);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) {
        lines.push(`d\t${full}\t${(st.mode & 0o777).toString(8)}`);
        walk(full, depth + 1);
      } else {
        const link = st.isSymbolicLink() ? fs.readlinkSync(full) : "";
        lines.push(`f\t${full}\t${st.size}\t${Math.trunc(st.mtimeMs)}\t${(st.mode & 0o777).toString(8)}\t${link}`);
      }
    }
  }
  for (const r of roots) {
    if (fs.existsSync(r)) walk(r, 1);
  }
  lines.sort();
  const h = crypto.createHash("sha256");
  h.update(lines.join("\n"));
  console.log(h.digest("hex"));
' -- "${ws_dirs[@]}"
