// Environment configuration. Fails fast (throws) on anything missing or malformed, so a typo stops the container
// at start instead of failing on the first job. In CLI mode (`fetch <url>`) the DISCORD_* variables are not needed.

import path from "node:path";

import type { HostRules } from "./bunkr/page.js";
import { anchoredRe, bunkrHostRe } from "./links.js";
import type { LogLevel } from "./log.js";

export const SNOWFLAKE_RE = /^\d{15,22}$/;
export const DEFAULT_SIGN_HOST_RE = /^[a-z0-9-]+\.cdn\.cr$/;
export const DEFAULT_MEDIA_HOST_RE = /^[a-z0-9-]+\.(scdn\.st|cdn\.cr)$/;
/**
 * Retry backoff between ATTEMPTS (per Bunkr page fetch, per download (re-signed every attempt) and per Nextcloud
 * request, incl. every chunk): 10 s, 60 s, then 5 min for every further one.
 */
export const BACKOFF_MS: readonly number[] = [10_000, 60_000, 300_000];

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

export type Mode = "bot" | "cli";

export interface Config {
  mode: Mode;
  /** DISCORD_BOT_TOKEN (never logged). Empty in CLI mode. */
  discordToken: string;
  /** DISCORD_OWNER_ID: the only Discord user whose messages are acted on. Empty in CLI mode. */
  ownerId: string;
  /** DISCORD_CHANNEL_ID: the text channel the bot listens in. Empty in CLI mode. */
  channelId: string;
  nextcloud: {
    /** NEXTCLOUD_URL without a trailing slash (may contain a path when Nextcloud lives under one). */
    url: string;
    /** NEXTCLOUD_USER: login name. */
    user: string;
    /** NEXTCLOUD_APP_PASSWORD (never logged). */
    appPassword: string;
  };
  /** NEXTCLOUD_FOLDER: folder relative to the user's files root, no leading/trailing slash. */
  folder: string;
  /** Page / sign / media host allowlists (BUNKR_HOST_RE, BUNKR_SIGN_HOST_RE, BUNKR_MEDIA_HOST_RE). */
  hostRules: HostRules;
  maxBytes: number;
  minFreeBytes: number;
  dataDir: string;
  chunkBytes: number;
  attempts: number;
  backoffMs: number[];
  stallMs: number;
  totalTimeoutMs: number;
  logLevel: LogLevel;
  /** Non-fatal remarks to log once at start (e.g. plain-http Nextcloud on a public name). */
  warnings: string[];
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

function num(env: Env, name: string, fallback: number, o: { min: number; max: number; integer?: boolean }): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+(\.\d+)?$/.test(raw)) throw new Error(`${name} must be a number`);
  const n = Number(raw);
  if (o.integer && !Number.isInteger(n)) throw new Error(`${name} must be a whole number`);
  if (n < o.min || n > o.max) throw new Error(`${name} must be between ${o.min} and ${o.max}`);
  return n;
}

/** True for names that are fine to reach over plain http: single-label (docker service), localhost, private IPs. */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h.includes(".") && !h.includes(":")) return true; // single label, e.g. "nextcloud" on a docker network
  if (h === "localhost" || /\.(local|lan|internal|home\.arpa|localhost)$/.test(h)) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254);
  }
  if (h.includes(":")) return h === "::1" || /^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h);
  return false;
}

function nextcloudUrl(raw: string, warnings: string[]): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("NEXTCLOUD_URL is not a valid URL (e.g. https://cloud.example.com)");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("NEXTCLOUD_URL must start with https:// or http://");
  if (u.username || u.password) throw new Error("NEXTCLOUD_URL must not contain credentials; use NEXTCLOUD_USER / NEXTCLOUD_APP_PASSWORD");
  if (u.search || u.hash) throw new Error("NEXTCLOUD_URL must not contain a query or fragment");
  if (u.protocol === "http:" && !isPrivateHost(u.hostname)) {
    warnings.push("NEXTCLOUD_URL uses plain http on a public name: the app password travels unencrypted; prefer https");
  }
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
}

/** First segments that only show up in a host path (v1 took one), never in a folder inside Nextcloud. */
const HOST_PATH_ROOTS = new Set(["srv", "mnt", "var", "home", "opt", "volume1", "root"]);

/**
 * Normalises NEXTCLOUD_FOLDER: relative to the files root, no `.`/`..` segments, no control characters. Rejects a v1
 * style host path (`/srv/nextcloud/data/<user>/files/Videos`), which would otherwise create that whole tree inside
 * Nextcloud.
 */
export function normaliseFolder(raw: string | undefined): string {
  const v = (raw ?? "").trim() || "Videos";
  if (/[\u0000-\u001f\u007f\\]/.test(v)) throw new Error("NEXTCLOUD_FOLDER must not contain control characters or backslashes");
  const segs = v.split("/").filter((s) => s.length > 0);
  if (!segs.length) throw new Error("NEXTCLOUD_FOLDER must name a folder (e.g. Videos or Media/Bunkr)");
  if (v.startsWith("/") && (HOST_PATH_ROOTS.has(segs[0]!) || segs.slice(0, -1).includes("files"))) {
    throw new Error("NEXTCLOUD_FOLDER is now relative to your Nextcloud files root (e.g. Videos), not a host path");
  }
  for (const s of segs) {
    if (s === "." || s === "..") throw new Error("NEXTCLOUD_FOLDER must not contain . or .. segments");
    if (s !== s.trim()) throw new Error("NEXTCLOUD_FOLDER segments must not start or end with spaces");
  }
  const out = segs.join("/");
  if (Buffer.byteLength(out) > 512) throw new Error("NEXTCLOUD_FOLDER is too long");
  return out;
}

export function loadConfig(env: Env = process.env, mode: Mode = "bot"): Config {
  const warnings: string[] = [];
  const bot = mode === "bot";
  const appPassword = required(env, "NEXTCLOUD_APP_PASSWORD");
  if (appPassword.length < 4) throw new Error("NEXTCLOUD_APP_PASSWORD looks wrong (too short); create an app password in Nextcloud → Settings → Security");
  const dataDir = env.DATA_DIR?.trim() || "/data";
  if (!path.isAbsolute(dataDir)) throw new Error("DATA_DIR must be an absolute path");
  const logLevel = (env.LOG_LEVEL?.trim().toLowerCase() || "info") as LogLevel;
  if (logLevel !== "info" && logLevel !== "debug") throw new Error("LOG_LEVEL must be info or debug");
  const chunkMb = num(env, "CHUNK_MB", 64, { min: 0, max: 1e6, integer: true });
  return {
    mode,
    discordToken: bot ? required(env, "DISCORD_BOT_TOKEN") : "",
    ownerId: bot ? snowflake(env, "DISCORD_OWNER_ID") : "",
    channelId: bot ? snowflake(env, "DISCORD_CHANNEL_ID") : "",
    nextcloud: {
      url: nextcloudUrl(required(env, "NEXTCLOUD_URL"), warnings),
      user: required(env, "NEXTCLOUD_USER"),
      appPassword,
    },
    folder: normaliseFolder(env.NEXTCLOUD_FOLDER),
    hostRules: {
      page: bunkrHostRe(env.BUNKR_HOST_RE ?? ""),
      sign: anchoredRe("BUNKR_SIGN_HOST_RE", env.BUNKR_SIGN_HOST_RE, DEFAULT_SIGN_HOST_RE),
      media: anchoredRe("BUNKR_MEDIA_HOST_RE", env.BUNKR_MEDIA_HOST_RE, DEFAULT_MEDIA_HOST_RE),
    },
    maxBytes: Math.floor(num(env, "MAX_FILE_GB", 5, { min: 0.001, max: 1024 }) * GiB),
    minFreeBytes: Math.floor(num(env, "MIN_FREE_GB", 2, { min: 0, max: 1024 }) * GiB),
    dataDir: path.resolve(dataDir),
    chunkBytes: Math.min(1024, Math.max(5, chunkMb)) * MiB,
    attempts: num(env, "ATTEMPTS", 4, { min: 1, max: 10, integer: true }),
    backoffMs: [...BACKOFF_MS],
    stallMs: num(env, "STALL_SECONDS", 120, { min: 10, max: 3600, integer: true }) * 1000,
    totalTimeoutMs: num(env, "TOTAL_TIMEOUT_MIN", 120, { min: 1, max: 24 * 60, integer: true }) * 60_000,
    logLevel,
    warnings,
  };
}

export type Command = { mode: "bot" } | { mode: "cli"; url: string } | { mode: "usage"; error?: string };

export const USAGE = "usage: node dist/index.js            (Discord bot)\n       node dist/index.js fetch <url>  (download one Bunkr link, print the result as JSON)";

/** Command line → mode. No arguments = bot; `fetch <url>` = one-shot CLI. */
export function parseArgs(argv: string[]): Command {
  if (argv.length === 0) return { mode: "bot" };
  if (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") return { mode: "usage" };
  if (argv[0] === "fetch") {
    if (argv.length !== 2 || !argv[1]) return { mode: "usage", error: "fetch takes exactly one URL" };
    return { mode: "cli", url: argv[1] };
  }
  return { mode: "usage", error: `unknown command: ${argv[0]!.slice(0, 40)}` };
}
