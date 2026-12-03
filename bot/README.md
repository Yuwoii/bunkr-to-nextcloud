# bunkr-to-nextcloud bot

A small Discord bot that is the "front door" for the bunkr-to-nextcloud downloader. You (the owner) paste Bunkr
**single-file** links (`https://bunkr.<tld>/f/<slug>`) as a top-level message in one channel. The bot writes one job
file per link into the shared inbox, reacts 📥, and later replies ✅ / ❌ to your message once the worker has written a
result file.

It is plain code: no LLM, no commands, no slash commands. The bot never contacts Bunkr and never writes to Nextcloud;
it only reads and writes the shared inbox / results directories.

## Behaviour

- **Owner only.** Messages from anyone except `DISCORD_OWNER_ID` are ignored silently.
- **One channel only.** Only top-level messages in `DISCORD_CHANNEL_ID` are acted on. Threads under that channel,
  other channels, DMs, bot / webhook / system messages and the bot's own messages are ignored. Every message in the
  channel stops at this route.
- **Per message:** up to 5 single-file links; the same slug twice counts once. Non-Bunkr URLs and other text are
  ignored. A bot @mention is stripped and otherwise ignored.
- **Errors** are answered in one ❌ reply per message:
  - `BK_ALBUM`: album links (`/a/…`) are not supported, nothing is downloaded.
  - `BK_BADURL`: a Bunkr host with some other path, or no Bunkr link at all (includes a usage hint).
  - `BK_INTERNAL`: the inbox could not be written; post the message again later.
- **Results:** each result becomes one reply to your original message (`✅ name: size → Videos/`,
  `✅ already in Videos/ as …`, or `❌ CODE: message`). With several links in one message the reply says which link
  (`link 2`). If you deleted the original message, the result is posted in the channel instead. Every reply has
  mentions disabled, and worker-provided text is treated as untrusted (single line, length-capped, URLs scrubbed,
  markdown escaped).
- **Restart safe:** answered result ids are stored in `BOT_STATE_DIR/replied.json`; on start, results that have not
  been answered yet get exactly one reply. Inbox files are swept by the bot once they have a result and have expired.
- **Fails soft:** if the state dir or inbox is not writable at start, the bot logs it, stays online and answers
  "downloads are disabled" in the channel instead of crashing. Missing Discord permissions (50001 / 50013) are logged
  with the list of permissions it needs, and that result is retried on the next scan.
- The bot token never appears in logs.

## Discord application setup

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) → **New Application**.
2. **Bot** tab → **Reset Token** → copy it into `DISCORD_BOT_TOKEN`. Treat it like a password.
3. Same tab, **Privileged Gateway Intents** → enable **Message Content Intent** (without it the bot sees empty messages).
   Presence and Server Members intents are not needed. You can also switch **Public Bot** off.
4. Invite the bot with the `bot` scope and these permissions: **View Channel**, **Read Message History**,
   **Send Messages**, **Add Reactions** (permission integer `68672`):

   ```
   https://discord.com/oauth2/authorize?client_id=<APPLICATION_ID>&scope=bot&permissions=68672
   ```

   No `applications.commands` scope is needed. Restricting the bot to the one channel with channel permission
   overrides is a good idea.
5. In Discord, enable **Settings → Advanced → Developer Mode**, then right-click yourself → **Copy User ID**
   (`DISCORD_OWNER_ID`) and the channel → **Copy Channel ID** (`DISCORD_CHANNEL_ID`).

Gateway intents used: `Guilds`, `GuildMessages`, `MessageContent`.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `DISCORD_BOT_TOKEN` | required | bot token |
| `DISCORD_OWNER_ID` | required | the only user whose messages are acted on (15–22 digit id) |
| `DISCORD_CHANNEL_ID` | required | the channel the bot listens in (15–22 digit id) |
| `BUNKR_INBOX_DIR` | `/data/inbox` | job files written here (read by the worker) |
| `BUNKR_RESULTS_DIR` | `/data/results` | result files read from here (written by the worker) |
| `BOT_STATE_DIR` | `/app/state` | `replied.json` |
| `BUNKR_HOST_RE` | `^(www\.)?bunkrr?\.[a-z]{2,6}$` | accepted Bunkr hosts, matched against the lower-cased hostname. Keep it in sync with the worker's `BUNKR_PAGE_HOST_RE` when Bunkr rotates domains |
| `BUNKR_DEST_LABEL` | `Videos` | folder name shown in ✅ replies (display only) |

A missing token, owner or channel, a malformed id or a relative path stops the bot at start with a clear message.
`BUNKR_HOST_RE` follows the worker's rules: it must be anchored with `^…$` and be a valid regex, otherwise the bot refuses to start (`BUNKR_HOST_RE must be anchored with ^$`), just as the worker exits with a config error. See `.env.example`.

## File contract with the worker

Each side writes only its own directory.

| Path | Writer | Content |
|---|---|---|
| `inbox/<id>.json` | this bot (`.<id>.json.tmp` → rename, mode 0644) | `{"v":1,"id","url","slug","channelId","messageId","createdAt"}` |
| `results/<id>.json` | the worker, once per id | `{"v":1,"id","status":"ok"\|"duplicate"\|"error","file"?,"bytes"?,"seconds"?,"code"?,"message"?}` |

`id` is `<messageId>-<n>` with `n` = 1..5, and `url` is normalised to `https://<host>/f/<slug>`.

The bot needs the inbox **read-write** (it creates job files and sweeps old ones) and the results **read-only**.
The worker usually runs as the Nextcloud uid (33) and the bot as uid 1000, so give the inbox directory to uid 1000
and make sure the worker can read it (job files are written 0644), e.g.:

```sh
sudo install -d -o 1000 -g 1000 -m 2755 /srv/bunkr-to-nextcloud/inbox
```

## Run with Docker

```sh
docker build -t bunkr-to-nextcloud-bot .
```

```yaml
services:
  bot:
    image: bunkr-to-nextcloud-bot
    restart: unless-stopped
    env_file: .env
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    mem_limit: 256m
    volumes:
      - /srv/bunkr-to-nextcloud/inbox:/data/inbox
      - /srv/bunkr-to-nextcloud/results:/data/results:ro
      - /srv/bunkr-to-nextcloud/bot-state:/app/state
```

Here `.env` is `bot/.env`, made from [`bot/.env.example`](.env.example). That file exists only for this
standalone setup; with the repository's `docker-compose.yml` use the root `.env` instead.

The image is multi-stage (`node:22-alpine`), runs compiled JavaScript as uid 1000 under `tini`, and needs no ports.
`/srv/bunkr-to-nextcloud/bot-state` must be writable by uid 1000.

## Development

```sh
npm ci
npm run typecheck
npm test          # node --test via tsx; no Discord connection needed
npm run build && DISCORD_BOT_TOKEN=… DISCORD_OWNER_ID=… DISCORD_CHANNEL_ID=… npm start
```

## License

MIT, see the repository's `LICENSE`.
