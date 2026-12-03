#!/usr/bin/env bash
# install.sh: install (or --uninstall) the bunkr-to-nextcloud host rescan units.
#
#   sudo ./install.sh --rescan-dir /srv/bunkr-to-nextcloud/rescan --user alice \
#                     --nc-path admin/files/Videos [--container nextcloud]
#   sudo ./install.sh --uninstall
#   ./install.sh --root /tmp/stage --rescan-dir ... --user ... --nc-path ...   # render only, no systemctl
#
# What it does:
#   - renders bunkr-rescan.path.in / bunkr-rescan.service.in (@...@ placeholders) into
#     <root>/etc/systemd/system/bunkr-rescan.{path,service}
#   - copies rescan.sh to <root><lib-dir>/rescan.sh (default /usr/local/lib/bunkr-to-nextcloud)
#   - writes <root>/etc/bunkr-to-nextcloud/rescan.env (RESCAN_DIR, NC_SCAN_PATH, NC_CONTAINER, NC_OCC_USER)
#   - without --root: systemctl daemon-reload, enable --now (and restart) bunkr-rescan.path
# Re-run it after changing an option or pulling a new version; it overwrites the installed copies.
#
# Options (each can also be given as the env variable in brackets):
#   --rescan-dir DIR   trigger dir the worker touches files in (absolute)         [RESCAN_DIR]
#   --user USER        account that runs the scan; must be able to use docker     [RUN_USER]
#   --group GROUP      group for the service (default: USER's primary group)      [RUN_GROUP]
#   --nc-path PATH     occ files:scan --path value, e.g. admin/files/Videos        [NC_SCAN_PATH]
#   --container NAME   Nextcloud container name (default nextcloud)               [NC_CONTAINER]
#   --occ-user UID     user for `docker exec -u` (default 33 = www-data)          [NC_OCC_USER]
#   --lib-dir DIR      where rescan.sh goes (default /usr/local/lib/bunkr-to-nextcloud) [LIB_DIR]
#   --root DIR         install into a staging root instead of /; skips root check and systemctl [DESTDIR]
#   --uninstall        disable the units and remove everything install.sh wrote (trigger dir is kept)
#   -h, --help
set -euo pipefail

prog=install.sh
die() { printf '%s: %s\n' "$prog" "$*" >&2; exit 1; }
usage() { sed -n '2,/^set -euo/{/^set -euo/d;s/^# \{0,1\}//;p}' "${BASH_SOURCE[0]}"; }

src="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
units=(bunkr-rescan.path bunkr-rescan.service)

rescan_dir="${RESCAN_DIR:-}"
run_user="${RUN_USER:-}"
run_group="${RUN_GROUP:-}"
nc_path="${NC_SCAN_PATH:-}"
container="${NC_CONTAINER:-nextcloud}"
occ_user="${NC_OCC_USER:-33}"
lib_dir="${LIB_DIR:-/usr/local/lib/bunkr-to-nextcloud}"
root="${DESTDIR:-}"
mode=install

need_arg() { [[ $# -ge 2 && -n "$2" ]] || die "$1 needs a value"; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --rescan-dir) need_arg "$@"; rescan_dir="$2"; shift 2 ;;
    --user)       need_arg "$@"; run_user="$2"; shift 2 ;;
    --group)      need_arg "$@"; run_group="$2"; shift 2 ;;
    --nc-path)    need_arg "$@"; nc_path="$2"; shift 2 ;;
    --container)  need_arg "$@"; container="$2"; shift 2 ;;
    --occ-user)   need_arg "$@"; occ_user="$2"; shift 2 ;;
    --lib-dir)    need_arg "$@"; lib_dir="$2"; shift 2 ;;
    --root)       need_arg "$@"; root="$2"; shift 2 ;;
    --uninstall)  mode=uninstall; shift ;;
    -h|--help)    usage; exit 0 ;;
    *)            usage >&2; exit 64 ;;
  esac
done

# Absolute path made only of characters that are safe in unit files, env files and sed replacements.
safe_abs_path() {
  [[ "$1" =~ ^/[A-Za-z0-9._@+/-]+$ ]] || return 1
  [[ "/$1/" != *"/../"* && "/$1/" != *"/./"* ]]
}

[[ -z "$root" ]] || safe_abs_path "$root" || die "--root must be an absolute path ([A-Za-z0-9._@+/-])"
root="${root%/}"
safe_abs_path "$lib_dir" || die "--lib-dir must be an absolute path ([A-Za-z0-9._@+/-])"
lib_dir="${lib_dir%/}"

unit_dir="$root/etc/systemd/system"
conf_dir="$root/etc/bunkr-to-nextcloud"
env_file=/etc/bunkr-to-nextcloud/rescan.env
rescan_sh="$lib_dir/rescan.sh"

if [[ -z "$root" && $EUID -ne 0 ]]; then
  die "must run as root (sudo), or use --root DIR to render into a staging root"
fi
own=()
if [[ $EUID -eq 0 ]]; then own=(-o root -g root); fi

if [[ "$mode" == uninstall ]]; then
  if [[ -z "$root" ]]; then
    systemctl disable --now bunkr-rescan.path 2>/dev/null || true
    systemctl stop bunkr-rescan.service 2>/dev/null || true
  fi
  for u in "${units[@]}"; do rm -f -- "$unit_dir/$u"; done
  rm -f -- "$root$rescan_sh" "$root$env_file"
  rmdir -- "$root$lib_dir" "$conf_dir" 2>/dev/null || true
  if [[ -z "$root" ]]; then
    systemctl daemon-reload
    systemctl reset-failed bunkr-rescan.path bunkr-rescan.service 2>/dev/null || true
  fi
  echo "$prog: uninstalled (the trigger dir and its contents were left as is)"
  exit 0
fi

# --- validate ---
[[ -n "$rescan_dir" ]] || die "--rescan-dir is required"
[[ -n "$run_user" ]] || die "--user is required"
[[ -n "$nc_path" ]] || die "--nc-path is required (e.g. admin/files/Videos)"
safe_abs_path "$rescan_dir" || die "--rescan-dir must be an absolute path ([A-Za-z0-9._@+/-])"
rescan_dir="${rescan_dir%/}"
[[ -n "$rescan_dir" ]] || die "--rescan-dir must not be /"
name_re='^[a-z_][a-z0-9_-]*[$]?$'
[[ "$run_user" =~ $name_re ]] || die "--user: invalid account name"
[[ "$run_user" != root ]] || die "--user: refusing to run the scan as root; use an account in the docker group"
[[ "$container" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || die "--container: invalid container name"
[[ "$occ_user" =~ ^[A-Za-z0-9_.-]+(:[A-Za-z0-9_.-]+)?$ ]] || die "--occ-user: invalid user"
# occ path: relative, no quotes/backslashes/$ (it ends up in a double-quoted env file value).
[[ "$nc_path" =~ ^[A-Za-z0-9._@+][A-Za-z0-9._@+\ /-]*$ ]] || die "--nc-path: use letters, digits, space and ._@+/- (e.g. admin/files/Videos)"
[[ "/$nc_path/" != *"/../"* ]] || die "--nc-path must not contain .."

if [[ -z "$run_group" ]]; then
  if run_group="$(id -gn -- "$run_user" 2>/dev/null)"; then :; elif [[ -n "$root" ]]; then
    run_group="$run_user"
  else
    die "--user $run_user: no such account"
  fi
fi
[[ "$run_group" =~ $name_re ]] || die "--group: invalid group name"

for f in "${units[@]/%/.in}" rescan.sh; do
  [[ -f "$src/$f" ]] || die "missing $src/$f"
done

if [[ -z "$root" ]]; then
  id -- "$run_user" >/dev/null 2>&1 || die "--user $run_user: no such account"
  [[ -d "$rescan_dir" ]] || die "trigger dir $rescan_dir missing; create it first (see README)"
  if ! id -nG -- "$run_user" | tr ' ' '\n' | grep -qx docker; then
    echo "$prog: WARNING: $run_user is not in the docker group; the scan will fail until it is" >&2
  fi
  # The service deletes triggers after each scan. If it can't, every scan "succeeds", the delete fails and the
  # path unit fires again: a full occ files:scan about once a minute, forever. Check with the same identity
  # systemd uses (User=, Group=, plus the user's supplementary groups).
  if command -v setpriv >/dev/null 2>&1; then
    setpriv --reuid="$run_user" --regid="$run_group" --init-groups -- test -w "$rescan_dir" -a -x "$rescan_dir" \
      || die "$run_user:$run_group cannot write $rescan_dir, so it could not delete triggers. Set RESCAN_GID in .env to that group and re-run scripts/setup-dirs.sh, or pass --group with the group that owns $rescan_dir"
  else
    echo "$prog: WARNING: setpriv not found; could not check that $run_user:$run_group can write $rescan_dir" >&2
  fi
fi

# --- install ---
install -d -m 0755 "${own[@]}" "$unit_dir" "$conf_dir" "$root$lib_dir"
install -m 0755 "${own[@]}" "$src/rescan.sh" "$root$rescan_sh"

tmp="$(mktemp)"
trap 'rm -f -- "$tmp"' EXIT
{
  echo "# Written by bunkr-to-nextcloud host/install.sh; re-run install.sh to change it."
  printf 'RESCAN_DIR="%s"\n' "$rescan_dir"
  printf 'NC_SCAN_PATH="%s"\n' "$nc_path"
  printf 'NC_CONTAINER="%s"\n' "$container"
  printf 'NC_OCC_USER="%s"\n' "$occ_user"
} >"$tmp"
install -m 0644 "${own[@]}" "$tmp" "$root$env_file"

for u in "${units[@]}"; do
  # All substituted values were validated above: none contains '|', '&' or '\'.
  sed -e "s|@RESCAN_DIR@|$rescan_dir|g" \
      -e "s|@RUN_USER@|$run_user|g" \
      -e "s|@RUN_GROUP@|$run_group|g" \
      -e "s|@ENV_FILE@|$env_file|g" \
      -e "s|@RESCAN_SH@|$rescan_sh|g" \
      "$src/$u.in" >"$tmp"
  if grep -q '@[A-Z_]*@' "$tmp"; then die "unrendered placeholder in $u"; fi
  install -m 0644 "${own[@]}" "$tmp" "$unit_dir/$u"
done

if [[ -n "$root" ]]; then
  echo "$prog: rendered into $root (no systemctl calls)"
  exit 0
fi

systemctl daemon-reload
systemctl enable --now bunkr-rescan.path
# --now does not restart an already-active path unit; restart so a re-run picks up edited units.
systemctl restart bunkr-rescan.path
systemctl --no-pager status bunkr-rescan.path || true
echo "$prog: installed; bunkr-rescan.path enabled and started"
