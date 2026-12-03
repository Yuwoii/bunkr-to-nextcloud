// Logger that ALWAYS redacts. Every line goes through redact() before it is written, so signed URLs, tokens,
// credentials and the configured secrets (Nextcloud app password, Discord bot token) never reach the log,
// whatever a caller passes in (strings, errors, stack traces).

export type LogLevel = "info" | "debug";

export interface Logger {
  debug(...parts: unknown[]): void;
  info(...parts: unknown[]): void;
  warn(...parts: unknown[]): void;
  error(...parts: unknown[]): void;
}

const R = "<redacted>";
/** Secrets shorter than this are not substituted (would shred ordinary words); config enforces longer values. */
const MIN_SECRET_LEN = 4;

let secrets: string[] = [];
let level: LogLevel = "info";
let writeOut: (line: string) => void = (l) => process.stdout.write(l + "\n");
let writeErr: (line: string) => void = (l) => process.stderr.write(l + "\n");

/**
 * Registers secret values that must never be logged (exact substrings). For a user + password pair the HTTP Basic
 * credential (base64 of `user:password`) is registered too. Replaces the previous set.
 */
export function setSecrets(values: (string | undefined)[], basicAuth?: { user: string; password: string }): void {
  const out = new Set<string>();
  for (const v of values) if (v && v.length >= MIN_SECRET_LEN) out.add(v);
  if (basicAuth?.user && basicAuth.password) out.add(Buffer.from(`${basicAuth.user}:${basicAuth.password}`).toString("base64"));
  // longest first, so a secret containing another one is replaced whole
  secrets = [...out].sort((a, b) => b.length - a.length);
}

export function setLevel(l: LogLevel): void {
  level = l;
}

/** Test hook: capture output. Returns a restore function. */
export function setWriters(out: (line: string) => void, err: (line: string) => void = out): () => void {
  const prev = [writeOut, writeErr] as const;
  writeOut = out;
  writeErr = err;
  return () => {
    [writeOut, writeErr] = prev;
  };
}

/** Removes secrets from any text: configured values, URL queries, token=/ex=, long hex, Authorization, userinfo. */
export function redact(input: string): string {
  let s = input;
  for (const v of secrets) s = s.split(v).join(R);
  return (
    s
      // credentials in a URL: scheme://user:pass@host
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:'"<>]+:[^\s/@'"<>]*@/gi, `$1${R}@`)
      // any URL query string (signed URLs carry their token there)
      .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s?#'"<>]*)\?[^\s'"<>]*/gi, `$1?${R}`)
      // loose token-ish parameters outside URLs
      .replace(/\b(token|ex|signature|sig|password|passwd|secret|apikey|api_key|access_token)=[^&\s'"<>,;]+/gi, `$1=${R}`)
      // JSON-ish "token": "…"
      .replace(/("(?:token|password|secret|authorization|appPassword)"\s*:\s*)"[^"]*"/gi, `$1"${R}"`)
      // Authorization headers / Basic / Bearer credentials
      .replace(/\b(authorization)(["']?\s*[:=]\s*["']?)(?:(?:basic|bearer|bot)\s+)?[^\s"',}]+/gi, `$1$2${R}`)
      .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._~-]{6,}/g, `$1 ${R}`)
      // 32+ hex chars (signatures, hashes, uuids without dashes)
      .replace(/\b[0-9a-f]{32,}\b/gi, "<hex>")
  );
}

function fmt(p: unknown): string {
  if (p instanceof Error) {
    const code = (p as { code?: unknown }).code;
    return (p.stack ?? `${p.name}: ${p.message}`) + (code !== undefined ? ` [code ${String(code)}]` : "");
  }
  if (typeof p === "string") return p;
  try {
    return JSON.stringify(p) ?? String(p);
  } catch {
    return String(p);
  }
}

function emit(lvl: "debug" | "info" | "warn" | "error", parts: unknown[]): void {
  if (lvl === "debug" && level !== "debug") return;
  const line = redact(`[${lvl}] ${parts.map(fmt).join(" ")}`);
  (lvl === "warn" || lvl === "error" ? writeErr : writeOut)(line);
}

export const log: Logger = {
  debug: (...p) => emit("debug", p),
  info: (...p) => emit("info", p),
  warn: (...p) => emit("warn", p),
  error: (...p) => emit("error", p),
};

/** Short error text for log lines (message only, redacted on output anyway). */
export const errText = (e: unknown): string => String((e as Error)?.message ?? e);
