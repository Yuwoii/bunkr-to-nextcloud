# Security policy

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

Report them privately through GitHub's security advisories:
**Security → Advisories → Report a vulnerability** on this repository
(<https://github.com/Yuwoii/bunkr-to-nextcloud/security/advisories/new>).

Include what you found, how to reproduce it and what an attacker could do with it. You should get a first
answer within a week. Fixes are released on `main`; there are no long-term support branches.

## Scope

In scope, for example:

- a way for anyone other than the configured owner to make the bot queue a download;
- the worker fetching a URL outside its host allowlists, following a redirect off them, or executing page content;
- a file name or page content that makes the worker write outside the target folder or overwrite an existing file;
- the Discord token, a Bunkr sign token or a signed media URL ending up in a log line or a result file;
- a half-finished download becoming visible to Nextcloud;
- privilege problems in `host/install.sh`, `host/rescan.sh` or `scripts/setup-dirs.sh`.

Out of scope: Bunkr itself, Discord, Nextcloud, and attacks that need someone who can already write to the
inbox directory, the `.env` file or the Docker socket (they control the pipeline by design).
