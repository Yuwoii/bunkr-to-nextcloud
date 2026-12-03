// Environment configuration. Fails fast (throws) on a missing token / owner / channel, a malformed snowflake,
// or an unanchored / invalid BUNKR_HOST_RE.

import { bunkrHostRe } from "./bunkr/links.js";
import { DEFAULT_DEST_LABEL } from "./bunkr/requests.js";

export const SNOWFLAKE_RE = /^\d{15,22}$/;
const DEST_LABEL_RE = /^[A-Za-z0-9 ._\-/]{1,64}$/;

export interface Config {
  /** DISCORD_BOT_TOKEN: the bot token (never logged). */
  discordToken: string;
  /** DISCORD_OWNER_ID: the only Discord user whose messages are acted on. */
  ownerId: string;
  /** DISCORD_CHANNEL_ID: the text channel the bot listens in. */
  channelId: string;
  /** BUNKR_INBOX_DIR: job files written here (shared with the worker, which reads them). */
  inboxDir: string;
  /** BUNKR_RESULTS_DIR: result files read from here (written by the worker). */
  resultsDir: string;
  /** BOT_STATE_DIR: replied.json (which results have been answered). */
  stateDir: string;
  /** BUNKR_HOST_RE: accepted Bunkr hostnames. */
  hostRe: RegExp;
  /** BUNKR_DEST_LABEL: folder name shown in ✅ replies (display only). */
  destLabel: string;
}

type Env = Record<string, string | undefined>;

function required(env: Env, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new Error(`${name} is required`);
  return v;
}

function snowflake(env: Env, name: string): string {
  const v = required(env, name);
  if (!SNOWFLAKE_RE.test(v)) throw new Error(`${name} must be a Discord id (15-22 digits); enable Developer Mode and use "Copy ID"`);
  return v;
}

function dir(env: Env, name: string, fallback: string): string {
  const v = env[name]?.trim() || fallback;
  if (!v.startsWith("/")) throw new Error(`${name} must be an absolute path`);
  return v;
}

export function loadConfig(env: Env = process.env): Config {
  const destLabel = env.BUNKR_DEST_LABEL?.trim() || DEFAULT_DEST_LABEL;
  if (!DEST_LABEL_RE.test(destLabel)) throw new Error("BUNKR_DEST_LABEL may only contain letters, digits, space, . _ - / (max 64)");
  return {
    discordToken: required(env, "DISCORD_BOT_TOKEN"),
    ownerId: snowflake(env, "DISCORD_OWNER_ID"),
    channelId: snowflake(env, "DISCORD_CHANNEL_ID"),
    inboxDir: dir(env, "BUNKR_INBOX_DIR", "/data/inbox"),
    resultsDir: dir(env, "BUNKR_RESULTS_DIR", "/data/results"),
    stateDir: dir(env, "BOT_STATE_DIR", "/app/state"),
    hostRe: bunkrHostRe(env.BUNKR_HOST_RE),
    destLabel: destLabel.replace(/\/+$/, "") || DEFAULT_DEST_LABEL,
  };
}
