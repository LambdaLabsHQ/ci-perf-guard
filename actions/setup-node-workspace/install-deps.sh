#!/usr/bin/env bash
# Fail-closed dependency installer with preserved node_modules verification for
# persistent self-hosted runners (npm & pnpm) and clean installs on hosted VMs.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MANIFEST_SCRIPT="$SCRIPT_DIR/manifest.sh"

preserve="${PRESERVE_NODE_MODULES:-false}"
pm_input="${PACKAGE_MANAGER:-auto}"
extra_key="${EXTRA_CACHE_KEY:-}"
runner_env="${RUNNER_ENV:-}"

# 1. Resolve package manager
if [ "$pm_input" = "auto" ]; then
  if [ -f pnpm-lock.yaml ]; then
    pm="pnpm"
  else
    pm="npm"
  fi
elif [ "$pm_input" = "npm" ] || [ "$pm_input" = "pnpm" ]; then
  pm="$pm_input"
else
  echo "[setup-node-workspace] unsupported package-manager: $pm_input" >&2
  exit 2
fi

write_output() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "$1=$2" >> "$GITHUB_OUTPUT"
  fi
}

write_output "package-manager" "$pm"

# 2. Ensure pinned pnpm binary via persistent host cache (zero corepack stall)
ensure_pnpm() {
  local want_ver node_major pnpm_root pnpm_prefix stage_prefix stale_prefix lock_dir held_lock log attempt
  want_ver="$(node "$SCRIPT_DIR/workspace-globs.mjs" pnpm-version)"
  node_major="$(node -p 'process.versions.node.split(".")[0]')"

  if [ "$runner_env" = "github-hosted" ]; then
    pnpm_prefix="${RUNNER_TEMP:-/tmp}/ci-perf-guard-pnpm-${want_ver}"
  else
    pnpm_root="${CI_PERF_GUARD_PNPM_BIN_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/ci-perf-guard/pnpm-bin}"
    pnpm_prefix="${pnpm_root}/node${node_major}-pnpm-${want_ver}"
  fi

  if [ -x "$pnpm_prefix/bin/pnpm" ] && [ "$("$pnpm_prefix/bin/pnpm" --version 2>/dev/null || true)" = "$want_ver" ]; then
    export PATH="$pnpm_prefix/bin:$PATH"
    if [ -n "${GITHUB_PATH:-}" ]; then echo "$pnpm_prefix/bin" >> "$GITHUB_PATH"; fi
    return 0
  fi

  log="$(mktemp)"
  stage_prefix=""
  stale_prefix=""
  held_lock=""
  cleanup_pnpm() {
    rm -f "$log"
    if [ -n "$held_lock" ]; then rmdir "$held_lock" 2>/dev/null || true; fi
    if [ -n "$stage_prefix" ]; then rm -rf "$stage_prefix"; fi
    if [ -n "$stale_prefix" ]; then rm -rf "$stale_prefix"; fi
  }
  trap cleanup_pnpm RETURN

  local install_prefix="$pnpm_prefix"
  if [ "$runner_env" != "github-hosted" ]; then
    mkdir -p "$pnpm_root"
    stage_prefix="$(mktemp -d "$pnpm_root/.node${node_major}-pnpm-${want_ver}.XXXXXX")"
    install_prefix="$stage_prefix"
  fi

  local installed=false
  for attempt in 1 2 3; do
    if npm install --global --prefix "$install_prefix" --no-audit --no-fund --prefer-offline "pnpm@${want_ver}" >"$log" 2>&1; then
      installed=true
      break
    fi
    cat "$log" >&2
    if [ "$attempt" -lt 3 ]; then
      sleep $((attempt * 2))
    fi
  done
  if [ "$installed" != true ]; then
    echo "[setup-node-workspace] failed to install pnpm@${want_ver}" >&2
    return 1
  fi

  local publish_prefix="$install_prefix"
  if [ "$runner_env" != "github-hosted" ]; then
    lock_dir="${pnpm_prefix}.lock"
    if mkdir "$lock_dir" 2>/dev/null; then
      held_lock="$lock_dir"
      if [ ! -x "$pnpm_prefix/bin/pnpm" ] || [ "$("$pnpm_prefix/bin/pnpm" --version 2>/dev/null || true)" != "$want_ver" ]; then
        if [ -e "$pnpm_prefix" ] || [ -L "$pnpm_prefix" ]; then
          stale_prefix="${pnpm_prefix}.stale.$$"
          mv "$pnpm_prefix" "$stale_prefix"
        fi
        mv "$stage_prefix" "$pnpm_prefix"
        stage_prefix=""
      fi
      rmdir "$lock_dir" 2>/dev/null || true
      held_lock=""
    fi
    if [ -x "$pnpm_prefix/bin/pnpm" ] && [ "$("$pnpm_prefix/bin/pnpm" --version 2>/dev/null || true)" = "$want_ver" ]; then
      publish_prefix="$pnpm_prefix"
    else
      local fallback="${RUNNER_TEMP:-/tmp}/ci-perf-guard-pnpm-${want_ver}-$$"
      rm -rf "$fallback"
      mv "$stage_prefix" "$fallback"
      stage_prefix=""
      publish_prefix="$fallback"
    fi
  fi

  export PATH="$publish_prefix/bin:$PATH"
  if [ -n "${GITHUB_PATH:-}" ]; then echo "$publish_prefix/bin" >> "$GITHUB_PATH"; fi
}

if [ "$pm" = "pnpm" ]; then
  ensure_pnpm
fi

# 3. Discover workspace globs & compute fail-closed state fingerprint
ws_globs=()
while IFS= read -r g; do
  [ -n "$g" ] && ws_globs+=("$g")
done < <(node "$SCRIPT_DIR/workspace-globs.mjs" globs)

pm_version="$("$pm" --version)"
node_version="$(node --version)"
platform_id="$(uname -sm)"

compute_state_fingerprint() {
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const crypto = require("node:crypto");

    const [pm, pmVer, nodeVer, plat, extra, ...globs] = process.argv.slice(1);
    const h = crypto.createHash("sha256");
    h.update(`schema=v1\npm=${pm}\npm_version=${pmVer}\nnode=${nodeVer}\nplatform=${plat}\nextra=${extra}\n`);

    const files = new Set();
    for (const f of ["package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc"]) {
      if (fs.existsSync(f) && fs.statSync(f).isFile()) files.add(f);
    }

    if (fs.existsSync("patches") && fs.statSync("patches").isDirectory()) {
      for (const entry of fs.readdirSync("patches").sort()) {
        const p = path.join("patches", entry);
        if (fs.statSync(p).isFile()) files.add(p);
      }
    }

    for (const g of globs) {
      if (g.endsWith("/*")) {
        const base = g.slice(0, -2);
        if (fs.existsSync(base) && fs.statSync(base).isDirectory()) {
          for (const entry of fs.readdirSync(base).sort()) {
            const p = path.join(base, entry, "package.json");
            if (fs.existsSync(p) && fs.statSync(p).isFile()) files.add(p);
          }
        }
      } else {
        const p = path.join(g, "package.json");
        if (fs.existsSync(p) && fs.statSync(p).isFile()) files.add(p);
      }
    }

    for (const f of [...files].sort()) {
      const buf = fs.readFileSync(f);
      const fh = crypto.createHash("sha256").update(buf).digest("hex");
      h.update(`file:${f}:${fh}\n`);
    }
    console.log(h.digest("hex"));
  ' -- "$pm" "$pm_version" "$node_version" "$platform_id" "$extra_key" "${ws_globs[@]}"
}

expected_state="$(compute_state_fingerprint)"

wipe_all_node_modules() {
  shopt -s nullglob
  rm -rf node_modules
  local g matched nm_dir
  for g in "${ws_globs[@]}"; do
    # shellcheck disable=SC2206
    matched=( $g/node_modules )
    for nm_dir in "${matched[@]}"; do
      rm -rf "$nm_dir"
    done
  done
}

wipe_workspace_links_only() {
  shopt -s nullglob
  local g matched nm_dir
  for g in "${ws_globs[@]}"; do
    # shellcheck disable=SC2206
    matched=( $g/node_modules )
    for nm_dir in "${matched[@]}"; do
      rm -rf "$nm_dir"
    done
  done
  rm -f node_modules/.pnpm-workspace-state-v1.json
}

run_install_cmd() {
  local force_pnpm_verify="${1:-false}"
  local attempt status=0
  for attempt in 1 2 3; do
    status=0
    if [ "$pm" = "npm" ]; then
      local subcmd="${NPM_INSTALL_CMD:-}"
      if [ -z "$subcmd" ]; then
        if [ -f package-lock.json ] || [ -f npm-shrinkwrap.json ]; then
          subcmd="ci"
        else
          subcmd="install"
        fi
      fi
      npm "$subcmd" --prefer-offline --no-audit --no-fund || status=$?
    else
      local pnpm_args=(install --frozen-lockfile --prefer-offline)
      if [ "$runner_env" != "github-hosted" ]; then
        pnpm_args+=(--child-concurrency=4 --network-concurrency=4)
      fi
      if [ "$force_pnpm_verify" = "true" ]; then
        pnpm_args+=(--config.optimistic-repeat-install=false)
      fi
      pnpm "${pnpm_args[@]}" || status=$?
    fi
    if [ "$status" -eq 0 ]; then
      return 0
    fi
    if [ "$attempt" -lt 3 ]; then
      echo "[setup-node-workspace] $pm install failed (exit $status), retrying ($attempt/3)..." >&2
      sleep $((attempt * ${INSTALL_RETRY_DELAY_SEC:-2}))
    fi
  done
  return "$status"
}

publish_stamps() {
  mkdir -p node_modules
  if [ "$pm" = "npm" ]; then
    local m
    m="$(bash "$MANIFEST_SCRIPT" npm)"
    printf '%s\n' "$m" > node_modules/.ci-nm-manifest
  else
    local mv ml
    mv="$(bash "$MANIFEST_SCRIPT" pnpm-vstore)"
    ml="$(bash "$MANIFEST_SCRIPT" pnpm-links)"
    printf '%s\n' "$mv" > node_modules/.ci-nm-vstore-manifest
    printf '%s\n' "$ml" > node_modules/.ci-nm-links-manifest
  fi
  printf '%s\n' "$expected_state" > node_modules/.ci-nm-state
  rm -f node_modules/.ci-nm-install.in-progress
}

# 4. Verify preserved node_modules (strictly fail-closed)
had_preserved=false
force_pnpm_verify=false

if [ "$preserve" = "true" ] && [ -d node_modules ]; then
  reset_reason=""
  if [ -e node_modules/.ci-nm-install.in-progress ]; then
    reset_reason="interrupted prior install sentinel present"
  elif [ ! -f node_modules/.ci-nm-state ]; then
    reset_reason="missing state stamp"
  elif [ "$pm" = "npm" ]; then
    if [ "$(cat node_modules/.ci-nm-state)" != "$expected_state" ]; then
      reset_reason="lockfile, node, or config fingerprint changed"
    elif [ ! -f node_modules/.ci-nm-manifest ]; then
      reset_reason="missing npm manifest stamp"
    elif { [ -f package-lock.json ] || [ -f npm-shrinkwrap.json ]; } && [ ! -f node_modules/.package-lock.json ]; then
      reset_reason="missing node_modules/.package-lock.json"
    else
      cur_m="$(bash "$MANIFEST_SCRIPT" npm 2>/dev/null)" || cur_m=""
      if [ -z "$cur_m" ] || [ "$cur_m" != "$(cat node_modules/.ci-nm-manifest)" ]; then
        reset_reason="node_modules manifest mismatch"
      fi
    fi
  else
    if [ ! -d node_modules/.pnpm ] || [ ! -f node_modules/.ci-nm-vstore-manifest ] || [ ! -f node_modules/.ci-nm-links-manifest ]; then
      reset_reason="missing pnpm store or manifest stamp"
    else
      cur_v="$(bash "$MANIFEST_SCRIPT" pnpm-vstore 2>/dev/null)" || cur_v=""
      if [ -z "$cur_v" ] || [ "$cur_v" != "$(cat node_modules/.ci-nm-vstore-manifest)" ]; then
        reset_reason="pnpm virtual store manifest mismatch"
      elif [ "$(cat node_modules/.ci-nm-state)" != "$expected_state" ]; then
        # Virtual store is verified intact; keep it and force full frozen-lockfile verification.
        echo "[setup-node-workspace] lockfile or workspace policy changed; pruning workspace links while keeping verified .pnpm store"
        had_preserved=true
        force_pnpm_verify=true
        : > node_modules/.ci-nm-install.in-progress
        wipe_workspace_links_only
      else
        cur_l="$(bash "$MANIFEST_SCRIPT" pnpm-links 2>/dev/null)" || cur_l=""
        if [ -z "$cur_l" ] || [ "$cur_l" != "$(cat node_modules/.ci-nm-links-manifest)" ]; then
          echo "[setup-node-workspace] workspace links manifest mismatch; pruning workspace links while keeping verified .pnpm store"
          had_preserved=true
          force_pnpm_verify=true
          : > node_modules/.ci-nm-install.in-progress
          wipe_workspace_links_only
        fi
      fi
    fi
  fi

  if [ -n "$reset_reason" ]; then
    echo "[setup-node-workspace] wiping preserved node_modules ($reset_reason)"
    wipe_all_node_modules
  elif [ "$force_pnpm_verify" != true ]; then
    echo "[setup-node-workspace] preserved $pm node_modules verified (${expected_state:0:12}); skipping install"
    write_output "cache-hit" "true"
    exit 0
  fi
fi

# 5. Execute install with clean-wipe recovery when updating a preserved tree
write_output "cache-hit" "false"
mkdir -p node_modules
: > node_modules/.ci-nm-install.in-progress

install_status=0
run_install_cmd "$force_pnpm_verify" || install_status=$?

if [ "$install_status" -ne 0 ]; then
  if [ "$had_preserved" = true ]; then
    echo "[setup-node-workspace] install against preserved node_modules failed (exit $install_status); wiping and retrying clean" >&2
    wipe_all_node_modules
    mkdir -p node_modules
    : > node_modules/.ci-nm-install.in-progress
    clean_status=0
    run_install_cmd false || clean_status=$?
    if [ "$clean_status" -ne 0 ]; then
      exit "$clean_status"
    fi
  else
    exit "$install_status"
  fi
fi

if [ "$preserve" = "true" ] || [ "$runner_env" != "github-hosted" ]; then
  publish_stamps
else
  rm -f node_modules/.ci-nm-install.in-progress
fi
