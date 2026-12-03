#!/usr/bin/env bash
# rescan.sh: make Nextcloud index new bunkr-to-nextcloud downloads.
#
# Contract:
#   - The worker touches <RESCAN_DIR>/<jobId> after renaming a finished download into the Nextcloud folder.
#   - bunkr-rescan.path (DirectoryNotEmpty=) starts bunkr-rescan.service, which runs this script as an
#     account in the docker group, with the settings from /etc/bunkr-to-nextcloud/rescan.env.
#   - We snapshot the trigger names, run ONE `occ files:scan --path=<NC_SCAN_PATH>`, then delete ONLY the
#     snapshotted triggers. Triggers that arrive mid-scan stay, so the path unit fires again.
#   - Scan failure: triggers stay, exit non-zero (after a short back-off so the path unit doesn't spin).
#   - Same back-off when triggers cannot be deleted after a good scan, or when only a stray subdirectory
#     keeps DirectoryNotEmpty= true (otherwise systemd re-runs us back to back forever).
#   - flock on the trigger dir: runs never overlap (a second run waits for the first).
#   - Empty trigger dir: no-op, exit 0 (no docker call).
#
# Env:
#   RESCAN_DIR          trigger dir (required, absolute path)
#   NC_SCAN_PATH        occ files:scan --path value, e.g. admin/files/Videos (required)
#   NC_CONTAINER        Nextcloud container name           (default nextcloud)
#   NC_OCC_USER         user for `docker exec -u`           (default 33 = www-data in the official image)
#   RESCAN_TIMEOUT      scan timeout, seconds               (default 600)
#   RESCAN_FAIL_SLEEP   back-off after a failure, seconds   (default 60; 0 for tests)
#   RESCAN_DOCKER       docker binary                       (default docker; tests point it at a fake)
#   RESCAN_DRY_RUN=1    print what would happen; never runs docker, never deletes
#
# Exit codes: 0 ok / nothing to do, 1 scan failed / timed out / triggers not deletable,
#             2 setup error (missing config, bad dir, lock).
set -euo pipefail

log() { printf 'bunkr-rescan: %s\n' "$*" >&2; }

dir="${RESCAN_DIR:-}"
scan_path="${NC_SCAN_PATH:-}"
container="${NC_CONTAINER:-nextcloud}"
occ_user="${NC_OCC_USER:-33}"
scan_timeout="${RESCAN_TIMEOUT:-600}"
fail_sleep="${RESCAN_FAIL_SLEEP:-60}"
docker_bin="${RESCAN_DOCKER:-docker}"
dry_run="${RESCAN_DRY_RUN:-0}"

if [[ -z "$dir" || "$dir" != /* ]]; then
  log "RESCAN_DIR must be set to an absolute path"
  exit 2
fi
if [[ -z "$scan_path" ]]; then
  log "NC_SCAN_PATH must be set (e.g. admin/files/Videos)"
  exit 2
fi
if [[ ! "$scan_timeout" =~ ^[1-9][0-9]*$ || ! "$fail_sleep" =~ ^[0-9]+$ ]]; then
  log "RESCAN_TIMEOUT must be a positive integer and RESCAN_FAIL_SLEEP a non-negative integer"
  exit 2
fi
if [[ ! -d "$dir" ]]; then
  log "trigger dir $dir missing"
  exit 2
fi
if [[ ! -r "$dir" ]]; then
  log "cannot open $dir for locking"
  exit 2
fi

# Lock the trigger dir itself (read-only fd on the directory): the same lock for the service and for a
# manual run, no extra lock file to own or clean up.
# (A failed redirection on `exec` kills a non-interactive bash before any `||` runs, hence the -r check above.)
exec 9<"$dir"
flock 9 || { log "cannot lock $dir"; exit 2; }

# Snapshot: every non-directory entry directly in the trigger dir (NUL-safe). Directories are never
# created by the worker; if one appears it is reported, because it would keep DirectoryNotEmpty= true forever.
triggers=()
while IFS= read -r -d '' name; do
  triggers+=("$name")
done < <(find "$dir" -mindepth 1 -maxdepth 1 ! -type d -printf '%f\0')

has_subdir="$(find "$dir" -mindepth 1 -maxdepth 1 -type d -print -quit)"
if [[ -n "$has_subdir" ]]; then
  log "WARNING: subdirectory in $dir; remove it by hand or the path unit keeps firing"
fi

if (( ${#triggers[@]} == 0 )); then
  log "no triggers, nothing to do"
  # A stray subdirectory keeps DirectoryNotEmpty= true, so systemd restarts us immediately: back off.
  if [[ -n "$has_subdir" && "$dry_run" != "1" ]] && (( fail_sleep > 0 )); then sleep "$fail_sleep"; fi
  exit 0
fi

scan_cmd=("$docker_bin" exec -u "$occ_user" "$container" php occ files:scan "--path=$scan_path" --quiet)

if [[ "$dry_run" == "1" ]]; then
  log "dry run: ${#triggers[@]} trigger(s); would run: timeout $scan_timeout ${scan_cmd[*]}"
  log "dry run: would delete: ${triggers[*]}"
  exit 0
fi

log "${#triggers[@]} trigger(s); scanning $scan_path"
start=$SECONDS
rc=0
timeout "$scan_timeout" "${scan_cmd[@]}" || rc=$?
if (( rc != 0 )); then
  if (( rc == 124 )); then
    log "scan timed out after ${scan_timeout}s; triggers kept"
  else
    log "scan failed (exit $rc); triggers kept"
  fi
  if (( fail_sleep > 0 )); then sleep "$fail_sleep"; fi
  exit 1
fi

rm_fail=0
for name in "${triggers[@]}"; do
  rm -f -- "${dir:?}/$name" || rm_fail=1
done
if (( rm_fail )); then
  # Without the back-off the path unit would re-run a full scan every few seconds.
  log "scan ok but cannot delete some triggers in $dir (check its owner/mode); backing off"
  if (( fail_sleep > 0 )); then sleep "$fail_sleep"; fi
  exit 1
fi
log "scan ok in $((SECONDS - start))s; removed ${#triggers[@]} trigger(s)"
exit 0
