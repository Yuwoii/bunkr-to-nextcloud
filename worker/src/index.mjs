// index.mjs: bunkr-to-nextcloud worker. Polls inbox/, downloads ONE job at a time into the dest folder,
// writes results/<id>.json.
//
// Contract: README.md (inbox/result JSON, reason codes, env). Directory ownership:
//   inbox/   read only (written by whatever queues jobs: a chat bot, a script, ...)
//   results/ written here, exactly once per id (atomic .tmp + rename); `status` is final
//   rescan/  one empty trigger file per finished download (an optional host unit runs `occ files:scan` and
//            deletes it); BUNKR_RESCAN_DIR=off disables it
//   state/   private: state.json {v, done:{id:{at,status}}, slugs:{slug:filename}} + heartbeat
//   dest     the folder mounted at BUNKR_DEST: downloads land as `.bunkr-<id>.part` (skipped by the Nextcloud
//            scanner; dot-files are ignored by media servers such as Jellyfin) and are moved in place
// Logging: one line per stage; never the sign token, `ex` or the signed media URL.
import { join } from "node:path";
import { open, stat, unlink } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { BunkrError, loadConfig, checkUrl, fetchPage, parsePage, signMediaUrl, redact } from "./bunkr.mjs";
import { downloadFile } from "./download.mjs";
import { buildFileName, detectContainer, placeFile } from "./names.mjs";
import {
  fileExists,
  listInbox,
  readJson,
  removeLeftoverParts,
  touch,
  writeHeartbeat,
  writeJsonAtomic,
} from "./fsutil.mjs";

const DONE_TTL_MS = 90 * 24 * 3600 * 1000;

export function makeLogger(out = console.log) {
  return (msg) => out(`${new Date().toISOString()} ${redact(msg)}`);
}

async function readHead(p, n = 4096) {
  const fh = await open(p, "r");
  try {
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

async function removeQuiet(p) {
  try {
    await unlink(p);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
}

/** Retry a retriable BunkrError with the configured backoff (used for the page fetch). */
async function withRetries(fn, cfg, deadline, log, sleep, what) {
  let last;
  for (let attempt = 1; attempt <= cfg.attempts; attempt++) {
    if (attempt > 1) {
      const wait = cfg.backoffMs[Math.min(attempt - 2, cfg.backoffMs.length - 1)];
      if (Date.now() + wait >= deadline) break;
      log(`${what}: retry in ${Math.round(wait / 1000)}s (attempt ${attempt}/${cfg.attempts})`);
      await sleep(wait);
    }
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof BunkrError) || e.final) throw e;
      last = e;
      log(`${what}: attempt ${attempt} failed: ${e.code} ${redact(e.message)}`);
    }
  }
  if (Date.now() >= deadline) {
    throw new BunkrError("BK_TIMEOUT", `the download took longer than ${Math.round(cfg.totalTimeoutMs / 60000)} min`, { final: true });
  }
  throw last;
}

/**
 * Run one job end to end (no dedupe, no result writing).
 * @returns {Promise<{file:string, bytes:number}>}
 * @throws {BunkrError}
 */
export async function processJob(job, cfg, deps = {}) {
  const log = deps.log ?? (() => {});
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const fetchImpl = deps.fetchImpl ?? fetch;
  const deadline = Date.now() + cfg.totalTimeoutMs;
  const tag = job.id;

  log(`${tag} page ${job.url}`);
  const page = await withRetries(() => fetchPage(job.url, cfg, fetchImpl), cfg, deadline, (m) => log(`${tag} ${m}`), sleep, "page");
  const parsed = parsePage(page.html);
  if (parsed.slug !== null && parsed.slug !== job.slug) {
    throw new BunkrError("BK_PARSE", "the page belongs to a different file", { final: true });
  }
  if (!checkUrl(parsed.signUrl, cfg.signHostRe, cfg)) {
    throw new BunkrError("BK_PARSE", "the signing host isn't on the allowlist (Bunkr may have changed it)", { final: true });
  }
  if (!checkUrl(parsed.cdnUrl, cfg.mediaHostRe, cfg)) {
    throw new BunkrError("BK_PARSE", "the media host isn't on the allowlist (Bunkr may have changed it)", { final: true });
  }
  const pageUrl = new URL(page.finalUrl);
  const referer = `${pageUrl.protocol}//${pageUrl.host}/`;
  log(`${tag} parsed: media host ${new URL(parsed.cdnUrl).hostname}, sign host ${new URL(parsed.signUrl).hostname}`);

  const partPath = join(cfg.dest, `.bunkr-${job.id}.part`);
  let signs = 0;
  try {
    const { bytes, expected } = await downloadFile({
      getUrl: async () => {
        signs++;
        log(`${tag} sign #${signs}`);
        return signMediaUrl(parsed.signUrl, parsed.cdnUrl, referer, cfg, fetchImpl);
      },
      partPath,
      referer,
      cfg,
      deadline,
      log: (m) => log(`${tag} ${m}`),
      sleep,
      fetchImpl,
    });
    const actual = (await stat(partPath)).size;
    if (actual !== bytes || (expected !== null && actual !== expected)) {
      throw new BunkrError("BK_HTTP", "the downloaded size doesn't match what the CDN announced");
    }
    const detected = detectContainer(await readHead(partPath));
    if (!detected) throw new BunkrError("BK_TYPE", "not a supported video (mp4/m4v/mov/mkv/webm)", { final: true });
    const wanted = buildFileName(parsed.title ?? "", job.slug, detected);
    const file = await placeFile(partPath, cfg.dest, wanted, undefined, async (f) => {
      // Best effort: the caller records slug -> name. Never fail a placed file over this.
      try {
        await deps.onPlaced?.(f);
      } catch (e) {
        log(`${tag} recording "${f}" in state failed: ${e?.code ?? e?.message ?? e}`);
      }
    });
    log(`${tag} saved "${file}" (${bytes} bytes, ${detected.ext})`);
    return { file, bytes };
  } catch (e) {
    await removeQuiet(partPath).catch(() => {});
    throw e;
  }
}

export class Worker {
  constructor(cfg, deps = {}) {
    this.cfg = cfg;
    this.log = deps.log ?? makeLogger();
    this.deps = { ...deps, log: this.log };
    this.state = { v: 1, done: {}, slugs: {} };
    this.reported = new Set(); // ids whose invalid inbox file was already logged
    this.stopping = false;
  }

  async init() {
    const removed = await removeLeftoverParts(this.cfg.dest);
    if (removed.length) this.log(`startup: removed ${removed.length} leftover part file(s)`);
    const s = await readJson(join(this.cfg.stateDir, "state.json"), null);
    if (s && typeof s === "object" && s.v === 1) {
      this.state = { v: 1, done: s.done && typeof s.done === "object" ? s.done : {}, slugs: s.slugs && typeof s.slugs === "object" ? s.slugs : {} };
    }
    this.pruneDone();
    this.log(`startup: ${Object.keys(this.state.done).length} done, ${Object.keys(this.state.slugs).length} known slugs`);
  }

  pruneDone(now = Date.now()) {
    for (const [id, d] of Object.entries(this.state.done)) {
      const t = Date.parse(d?.at);
      if (!Number.isFinite(t) || now - t > DONE_TTL_MS) delete this.state.done[id];
    }
  }

  async saveState() {
    await writeJsonAtomic(this.cfg.stateDir, "state.json", this.state);
  }

  async writeResult(id, result) {
    await writeJsonAtomic(this.cfg.resultsDir, `${id}.json`, { v: 1, id, ...result });
    this.state.done[id] = { at: new Date().toISOString(), status: result.status };
    await this.saveState();
    this.log(`${id} result ${result.status}${result.code ? ` ${result.code}` : ""}`);
  }

  /** Touch rescan/<id>; failures are logged, never thrown. */
  async triggerRescan(id) {
    if (!this.cfg.rescanDir) return;
    try {
      await touch(join(this.cfg.rescanDir, id));
    } catch (e) {
      this.log(`${id} rescan trigger failed: ${e?.code ?? e?.message ?? e}`);
    }
  }

  async hasResult(id) {
    return fileExists(join(this.cfg.resultsDir, `${id}.json`));
  }

  /** Pick the next job: valid inbox entries not done and without a result. */
  async nextEntry() {
    const pageOk = (u) => checkUrl(u, this.cfg.pageHostRe, this.cfg);
    const entries = await listInbox(this.cfg.inboxDir, pageOk, (id) => Boolean(this.state.done[id]));
    for (const e of entries) {
      if (await this.hasResult(e.id)) {
        if (!this.state.done[e.id]) {
          this.state.done[e.id] = { at: new Date().toISOString(), status: "unknown" };
          await this.saveState();
        }
        continue;
      }
      return e;
    }
    return null;
  }

  /** Process at most one job. Returns true when a job was handled. */
  async runOnce() {
    const entry = await this.nextEntry();
    if (!entry) return false;
    const { id } = entry;
    if (entry.error) {
      this.log(`${id} invalid job file: ${entry.error}`);
      await this.writeResult(id, { status: "error", code: "BK_INTERNAL", message: `invalid job file (${entry.error})` });
      return true;
    }
    const job = entry.job;
    const t0 = Date.now();

    // Dedupe: a slug we already saved, whose file is still in the dest folder -> no network.
    const known = this.state.slugs[job.slug];
    if (typeof known === "string" && known && !known.includes("/")) {
      try {
        const st = await stat(join(this.cfg.dest, known));
        if (st.isFile()) {
          this.log(`${id} duplicate of "${known}"`);
          // Cheap and harmless when already indexed; covers a crash between placing a file and its trigger.
          await this.triggerRescan(id);
          await this.writeResult(id, { status: "duplicate", file: known, bytes: st.size, seconds: 0 });
          return true;
        }
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
    }

    try {
      const onPlaced = async (file) => {
        // Remember the slug as soon as the file has its final name (before the .part link is dropped): if we
        // die before the result is written, the re-run becomes a duplicate instead of a " (2)" copy.
        this.state.slugs[job.slug] = file;
        await this.saveState();
      };
      const { file, bytes } = await processJob(job, this.cfg, { ...this.deps, onPlaced });
      this.state.slugs[job.slug] = file;
      await this.saveState();
      // The file is in place: a failed trigger must not turn this into an error (the next trigger rescans all).
      await this.triggerRescan(id);
      await this.writeResult(id, { status: "ok", file, bytes, seconds: Math.round((Date.now() - t0) / 1000) });
    } catch (e) {
      const err =
        e instanceof BunkrError ? e : new BunkrError("BK_INTERNAL", "internal error in the download worker", { final: true });
      if (!(e instanceof BunkrError)) this.log(`${id} internal error: ${e?.code ?? ""} ${redact(e?.message ?? e)}`);
      await this.writeResult(id, {
        status: "error",
        code: err.code,
        message: redact(err.message).slice(0, 300),
        seconds: Math.round((Date.now() - t0) / 1000),
      });
    }
    return true;
  }

  async loop() {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    while (!this.stopping) {
      let worked = false;
      try {
        worked = await this.runOnce();
      } catch (e) {
        this.log(`loop error: ${e?.code ?? ""} ${redact(e?.message ?? e)}`);
        await sleep(this.cfg.pollMs * 6);
      }
      if (!worked && !this.stopping) await sleep(this.cfg.pollMs);
    }
  }
}

async function main() {
  const log = makeLogger();
  let cfg;
  try {
    cfg = loadConfig(process.env);
  } catch (e) {
    log(`config error: ${e.message}`);
    process.exit(2);
  }
  const w = new Worker(cfg, { log });
  const beat = () => writeHeartbeat(cfg.stateDir).catch((e) => log(`heartbeat failed: ${e.code ?? e.message}`));
  await beat();
  setInterval(beat, 30_000).unref();
  const stop = (sig) => {
    log(`${sig}: exiting (an unfinished .part is removed on the next start)`);
    process.exit(0);
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
  await w.init();
  log(`bunkr-to-nextcloud worker ready: dest ${cfg.dest}, poll ${cfg.pollMs} ms, max ${cfg.maxFileBytes / 1024 ** 3} GiB, attempts ${cfg.attempts}`);
  await w.loop();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(`${new Date().toISOString()} fatal: ${redact(e?.stack ?? e)}`);
    process.exit(1);
  });
}
