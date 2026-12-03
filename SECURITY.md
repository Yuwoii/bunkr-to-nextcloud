# Security policy

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

Report them privately through GitHub's security advisories:
**Security → Advisories → Report a vulnerability** on this repository
(<https://github.com/Yuwoii/bunkr-to-nextcloud/security/advisories/new>).

Include what you found, how to reproduce it and what an attacker could do with it. You should get a first
answer within a week. Fixes are released on `main`.

## Scope

In scope, for example:

- a way for anyone other than the configured owner to make the bot queue a download;
- fetching a URL outside the Bunkr host allowlists, following a redirect off them, or executing page content;
- sending the Nextcloud credentials anywhere but `NEXTCLOUD_URL`'s origin (e.g. by following a redirect);
- a file name or page content that makes the bot write outside `NEXTCLOUD_FOLDER` in Nextcloud, outside
  `DATA_DIR` locally, or overwrite an existing file;
- the Discord token, the Nextcloud app password, a Bunkr sign token or a signed media URL ending up in a log line
  or a Discord reply;
- a half-finished or rejected download becoming visible in Nextcloud.

Out of scope: Bunkr itself, Discord, Nextcloud, and attacks that need someone who can already write to the `.env`
file, the data volume or the Docker socket (they control the bot by design).

Version 2.x is supported. 1.x (branch `release/1.x`) gets security fixes only on a best-effort basis.
