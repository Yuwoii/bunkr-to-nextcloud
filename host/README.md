# Host rescan units

The worker writes finished downloads straight into a folder inside the Nextcloud data directory.
Nextcloud only lists files it has indexed, so after each download the worker touches an empty
trigger file `<trigger dir>/<jobId>`. These host units turn those triggers into one
`occ files:scan` run:

```
worker ──touch──► <trigger dir>/<jobId>
bunkr-rescan.path (DirectoryNotEmpty=<trigger dir>)
  └─► bunkr-rescan.service ─► rescan.sh
        snapshot triggers ─► docker exec -u 33 <container> php occ files:scan --path=<nc-path> --quiet
        ─► delete only the snapshotted triggers
```

| File | Purpose |
|---|---|
| `bunkr-rescan.path.in` | path unit template (`@RESCAN_DIR@`) |
| `bunkr-rescan.service.in` | oneshot service template (`@RESCAN_DIR@ @RUN_USER@ @RUN_GROUP@ @ENV_FILE@ @RESCAN_SH@`) |
| `rescan.sh` | the scan script (installed to `/usr/local/lib/bunkr-to-nextcloud/rescan.sh`) |
| `install.sh` | renders and installs the units, writes `/etc/bunkr-to-nextcloud/rescan.env`, enables the path unit |

## Behaviour

- **One scan per batch.** Triggers that arrive while a scan runs stay and fire the path unit again.
- **Never overlaps.** `rescan.sh` holds `flock` on the trigger dir; a second run waits.
- **Bounded.** The scan runs under `timeout` (`RESCAN_TIMEOUT`, default 600 s); `TimeoutStartSec=15min` is a backstop.
- **Failure back-off.** On a failed or timed-out scan the triggers are kept and the script sleeps
  `RESCAN_FAIL_SLEEP` (default 60 s) before exiting non-zero, so a broken Nextcloud is retried about once a
  minute. `StartLimitIntervalSec=0` keeps systemd's start rate limit from parking the path unit in `failed`.
  The same back-off applies when triggers can't be deleted or a stray subdirectory sits in the trigger dir.
- **Empty trigger dir = no-op** (no docker call, exit 0).
- Runs as an unprivileged account in the `docker` group (`NoNewPrivileges`, `ProtectSystem=full`,
  `PrivateTmp`), never as root.

## Install

Prerequisites: systemd, Docker, the Nextcloud container running, and the trigger dir created so that
both the worker (it writes triggers) and the service account (it deletes them) can write to it. Create it
with the repository's one ownership recipe, `scripts/setup-dirs.sh`, which makes `rescan/`
`WORKER_UID:RESCAN_GID` mode 2775. Then either set `RESCAN_GID` in `.env` to the service account's group
(as below), or keep `RESCAN_GID` and pass `--group <that group's name>` to `install.sh`. Do not chown
`rescan/` by hand: re-running `setup-dirs.sh` would reset it to `RESCAN_GID`. `install.sh` checks that the
service identity can write the dir and refuses to install otherwise. Example with a service account
`alice` in the `docker` group:

```sh
# in .env: RESCAN_GID=<output of: id -g alice>
sudo ../scripts/setup-dirs.sh --env-file ../.env
sudo ./install.sh \
  --rescan-dir /srv/bunkr-to-nextcloud/rescan \
  --user alice \
  --nc-path admin/files/Videos \
  --container nextcloud
systemctl status bunkr-rescan.path
journalctl -t bunkr-rescan -f
```

`--nc-path` is the `occ files:scan --path` value: `<nextcloud user>/files/<folder>`. It must match the
folder the worker downloads into (e.g. worker target `/srv/nextcloud/data/admin/files/Videos` gives
`admin/files/Videos`).

| Option | Env | Default | Notes |
|---|---|---|---|
| `--rescan-dir DIR` | `RESCAN_DIR` | (required) | trigger dir, absolute |
| `--user USER` | `RUN_USER` | (required) | service account; must be in the `docker` group; not `root` |
| `--group GROUP` | `RUN_GROUP` | USER's primary group | use the group whose gid is `RESCAN_GID` if it is not USER's primary group |
| `--nc-path PATH` | `NC_SCAN_PATH` | (required) | `occ files:scan --path` |
| `--container NAME` | `NC_CONTAINER` | `nextcloud` | Nextcloud container |
| `--occ-user UID` | `NC_OCC_USER` | `33` | `docker exec -u` (www-data in the official image) |
| `--lib-dir DIR` | `LIB_DIR` | `/usr/local/lib/bunkr-to-nextcloud` | where `rescan.sh` is installed |
| `--root DIR` | `DESTDIR` | (none) | render into a staging root; no root needed, no `systemctl` |

Re-run `install.sh` with new options to change the configuration (it overwrites the installed copies
and restarts the path unit). The runtime settings live in `/etc/bunkr-to-nextcloud/rescan.env`.

Uninstall (keeps the trigger dir; pass the same `--lib-dir` if you changed it):

```sh
sudo ./install.sh --uninstall
```

## Manual run / testing

```sh
# preview: never calls docker, never deletes
sudo -u alice env RESCAN_DIR=/srv/bunkr-to-nextcloud/rescan NC_SCAN_PATH=admin/files/Videos \
  RESCAN_DRY_RUN=1 /usr/local/lib/bunkr-to-nextcloud/rescan.sh
```

Extra env understood by `rescan.sh`: `RESCAN_TIMEOUT` (s, default 600), `RESCAN_FAIL_SLEEP` (s, default 60),
`RESCAN_DOCKER` (docker binary, for tests), `RESCAN_DRY_RUN=1`.
Exit codes: `0` ok / nothing to do, `1` scan failed / timed out / triggers not deletable, `2` setup error.

## Without systemd

The units are optional. Downloads are complete on disk either way; Nextcloud just won't list them until
the next `occ files:scan` of that folder. Alternatives:

- **cron**: run `rescan.sh` every few minutes as an account in the `docker` group (it is a no-op when
  there are no triggers):

  ```cron
  */5 * * * * RESCAN_DIR=/srv/bunkr-to-nextcloud/rescan NC_SCAN_PATH=admin/files/Videos /usr/local/lib/bunkr-to-nextcloud/rescan.sh
  ```

- or scan on a schedule and ignore the triggers entirely:
  `docker exec -u 33 nextcloud php occ files:scan --path=admin/files/Videos --quiet`
  (the trigger files then pile up harmlessly; clean them up now and then).
