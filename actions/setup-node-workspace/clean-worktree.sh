#!/usr/bin/env bash
# Cleans a persistent runner worktree after actions/checkout(clean: false)
# while preserving root and declared workspace `node_modules` trees.
#
# Fail-closed invariants when PRESERVE_NODE_MODULES=true:
# - Only `/node_modules` and declared workspace `<glob>/node_modules` are
#   excluded from `git clean -ffdx`.
# - Orphan workspace `node_modules` whose parent lacks `package.json` are pruned.
# - Mutable tool caches inside preserved `node_modules` (`.cache`, `.vite`,
#   `.vite-temp`, `.astro`, `.tmp`, `.eslintcache`, `.turbo`) are scrubbed.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

git sparse-checkout disable 2>/dev/null || true

if [ "${PRESERVE_NODE_MODULES:-false}" != "true" ]; then
  if [ -d .git ] || git rev-parse --git-dir >/dev/null 2>&1; then
    git clean -ffdx
  fi
  exit 0
fi

globs=()
if command -v node >/dev/null 2>&1; then
  while IFS= read -r g; do
    [ -n "$g" ] && globs+=("$g")
  done < <(node "$SCRIPT_DIR/workspace-globs.mjs" globs)
elif [ -n "${WORKSPACE_GLOBS:-}" ]; then
  # shellcheck disable=SC2206
  globs=( $WORKSPACE_GLOBS )
fi

clean_args=(-ffdx -e '/node_modules')
for g in "${globs[@]}"; do
  clean_args+=(-e "/${g}/node_modules")
done

if [ -d .git ] || git rev-parse --git-dir >/dev/null 2>&1; then
  git clean "${clean_args[@]}"
fi

shopt -s nullglob

nm_dirs=()
[ -d node_modules ] && nm_dirs+=(node_modules)
for g in "${globs[@]}"; do
  # Intentional glob expansion for workspace directories.
  # shellcheck disable=SC2206
  matched=( $g/node_modules )
  for nm_dir in "${matched[@]}"; do
    [ -d "$nm_dir" ] || continue
    parent_dir="$(dirname "$nm_dir")"
    if [ ! -f "$parent_dir/package.json" ]; then
      rm -rf "$nm_dir"
      rmdir "$parent_dir" 2>/dev/null || true
    else
      nm_dirs+=("$nm_dir")
    fi
  done
done

for nm_dir in "${nm_dirs[@]}"; do
  [ -d "$nm_dir" ] || continue
  rm -rf \
    "$nm_dir/.cache" \
    "$nm_dir/.vite" \
    "$nm_dir/.vite-temp" \
    "$nm_dir/.astro" \
    "$nm_dir/.tmp" \
    "$nm_dir/.eslintcache" \
    "$nm_dir/.turbo"
done
