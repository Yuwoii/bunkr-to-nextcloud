#!/usr/bin/env bash
# Create the bunkr-to-nextcloud spool directories with the ownership/mode scheme the containers expect.
# Idempotent: existing directories are only re-owned / re-moded. Needs root (chown to other uids).
#
#   DATA_DIR/inbox      BOT_UID:BOT_GID        2755  bot writes jobs (files 0644), worker reads (mounted :ro)
#   DATA_DIR/results    WORKER_UID:WORKER_GID  0755  worker writes results (files 0644), bot reads
#   DATA_DIR/state      WORKER_UID:WORKER_GID  0755  worker private: state.json + heartbeat
#   DATA_DIR/rescan     WORKER_UID:RESCAN_GID  2775  worker touches triggers, host rescan service deletes them
#   DATA_DIR/bot-state  BOT_UID:BOT_GID        0700  bot private: replied.json
#
# Settings come from the environment, then from the .env file (read as plain KEY=VALUE, never executed),
# then from the defaults below.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: sudo scripts/setup-dirs.sh [--env-file FILE] [--data-dir DIR] [--dry-run]

  --env-file FILE  read DATA_DIR, NEXTCLOUD_FOLDER, WORKER_UID/GID, BOT_UID/GID, RESCAN_GID from FILE
                   (default: .env next to docker-compose.yml, if it exists)
  --data-dir DIR   override DATA_DIR
  --dry-run        print what would be done, change nothing (does not need root)
  -h, --help       this help

Defaults: WORKER_UID=33 WORKER_GID=33 BOT_UID=1000 BOT_GID=1000 RESCAN_GID=$BOT_GID
USAGE
}

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
env_file="$script_dir/../.env"
env_file_given=0
dry_run=0
cli_data_dir=""

while [ $# -gt 0 ]; do
  case "$1" in
    --env-file) [ $# -ge 2 ] || { echo "error: --env-file needs a value" >&2; exit 2; }; env_file=$2; env_file_given=1; shift 2 ;;
    --data-dir) [ $# -ge 2 ] || { echo "error: --data-dir needs a value" >&2; exit 2; }; cli_data_dir=$2; shift 2 ;;
    --dry-run) dry_run=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

# from_env_file KEY -> prints the value of KEY from the env file (last one wins), quotes stripped.
from_env_file() {
  [ -f "$env_file" ] || return 0
  local line val
  line=$(grep -E "^[[:space:]]*$1=" "$env_file" | tail -n 1 || true)
  [ -n "$line" ] || return 0
  val=${line#*=}
  val=${val%$'\r'}
  case "$val" in
    \"*\") val=${val#\"}; val=${val%\"} ;;
    \'*\') val=${val#\'}; val=${val%\'} ;;
  esac
  printf '%s' "$val"
}

# setting KEY DEFAULT -> environment, then env file, then default
setting() {
  local v=${!1:-}
  [ -n "$v" ] || v=$(from_env_file "$1")
  [ -n "$v" ] || v=$2
  printf '%s' "$v"
}

if [ "$env_file_given" -eq 1 ] && [ ! -f "$env_file" ]; then
  echo "error: env file not found: $env_file" >&2; exit 2
fi

DATA_DIR=${cli_data_dir:-$(setting DATA_DIR "")}
NEXTCLOUD_FOLDER=$(setting NEXTCLOUD_FOLDER "")
WORKER_UID=$(setting WORKER_UID 33)
WORKER_GID=$(setting WORKER_GID 33)
BOT_UID=$(setting BOT_UID 1000)
BOT_GID=$(setting BOT_GID 1000)
RESCAN_GID=$(setting RESCAN_GID "$BOT_GID")

[ -n "$DATA_DIR" ] || { echo "error: DATA_DIR is not set (in the environment, .env or --data-dir)" >&2; exit 2; }
case "$DATA_DIR" in
  /) echo "error: DATA_DIR must not be /" >&2; exit 2 ;;
  /*) ;;
  *) echo "error: DATA_DIR must be an absolute path: $DATA_DIR" >&2; exit 2 ;;
esac
case "/$DATA_DIR/" in
  */../*|*/./*) echo "error: DATA_DIR must not contain . or .. components: $DATA_DIR" >&2; exit 2 ;;
esac
DATA_DIR=${DATA_DIR%/}
for pair in "WORKER_UID=$WORKER_UID" "WORKER_GID=$WORKER_GID" "BOT_UID=$BOT_UID" "BOT_GID=$BOT_GID" "RESCAN_GID=$RESCAN_GID"; do
  case "${pair#*=}" in
    ''|*[!0-9]*) echo "error: ${pair%%=*} must be a numeric id, got '${pair#*=}'" >&2; exit 2 ;;
  esac
done
if [ "$WORKER_UID" -eq 0 ] || [ "$BOT_UID" -eq 0 ]; then
  echo "error: refusing to set up directories for uid 0; the containers must not run as root" >&2; exit 2
fi

if [ "$dry_run" -eq 0 ] && [ "$(id -u)" -ne 0 ]; then
  echo "error: run as root (sudo), or use --dry-run" >&2; exit 2
fi

run() {
  echo "+ $*"
  [ "$dry_run" -eq 1 ] || "$@"
}

# ensure_dir PATH UID GID MODE
ensure_dir() {
  local path=$1 uid=$2 gid=$3 mode=$4
  if [ -L "$path" ]; then
    echo "error: $path is a symlink; refusing to change it" >&2; exit 1
  fi
  if [ -d "$path" ]; then
    local cur
    cur=$(stat -c '%u:%g %a' "$path")
    if [ "$cur" = "$uid:$gid ${mode#0}" ]; then
      echo "ok  $path ($uid:$gid $mode)"
      return
    fi
    echo "fix $path (was $cur)"
    run chown "$uid:$gid" "$path"
    # 5-digit mode: GNU chmod keeps a directory's setgid bit for 4-digit modes unless it is spelled out.
    run chmod "0$mode" "$path"
  elif [ -e "$path" ]; then
    echo "error: $path exists and is not a directory" >&2; exit 1
  else
    echo "new $path"
    run install -d -o "$uid" -g "$gid" -m "$mode" "$path"
  fi
}

echo "DATA_DIR=$DATA_DIR  worker=$WORKER_UID:$WORKER_GID  bot=$BOT_UID:$BOT_GID  rescan group=$RESCAN_GID"
[ "$dry_run" -eq 0 ] || echo "(dry run: nothing is changed)"

if [ ! -d "$DATA_DIR" ]; then
  echo "new $DATA_DIR"
  run install -d -m 0755 "$DATA_DIR"
fi

ensure_dir "$DATA_DIR/inbox"     "$BOT_UID"    "$BOT_GID"    2755
ensure_dir "$DATA_DIR/results"   "$WORKER_UID" "$WORKER_GID" 0755
ensure_dir "$DATA_DIR/state"     "$WORKER_UID" "$WORKER_GID" 0755
ensure_dir "$DATA_DIR/rescan"    "$WORKER_UID" "$RESCAN_GID" 2775
ensure_dir "$DATA_DIR/bot-state" "$BOT_UID"    "$BOT_GID"    0700

# Job files must stay world-readable so the worker (another uid) can read them.
if [ -d "$DATA_DIR/inbox" ]; then
  while IFS= read -r -d '' f; do
    run chmod 0644 "$f"
  done < <(find "$DATA_DIR/inbox" -maxdepth 1 -type f ! -perm 0644 -print0)
fi

# The download folder itself is Nextcloud's: only check it, never change it.
if [ -n "$NEXTCLOUD_FOLDER" ]; then
  if [ -d "$NEXTCLOUD_FOLDER" ]; then
    owner=$(stat -c '%u:%g' "$NEXTCLOUD_FOLDER")
    if [ "$owner" = "$WORKER_UID:$WORKER_GID" ]; then
      echo "ok  $NEXTCLOUD_FOLDER is owned by $owner (worker uid matches)"
    else
      echo "warn: $NEXTCLOUD_FOLDER is owned by $owner, but the worker runs as $WORKER_UID:$WORKER_GID." >&2
      echo "      Set WORKER_UID/WORKER_GID in .env to the Nextcloud data owner, or the worker cannot write there." >&2
    fi
  else
    echo "warn: NEXTCLOUD_FOLDER $NEXTCLOUD_FOLDER does not exist. Create it in Nextcloud (web UI or sync client)" >&2
    echo "      so it is owned by the Nextcloud uid and known to Nextcloud's database." >&2
  fi
fi

echo "done."
