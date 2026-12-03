// runJob: one Bunkr link → one file in Nextcloud. Orchestration only; the Bunkr side (src/bunkr/*) and the WebDAV
// client (src/nextcloud/webdav.ts) are injected, so this file is testable with fakes.
//
//   1. dedupe: state.slugs[slug] and the remote file still exists → duplicate; then ensure the folder (preflight:
//      bad credentials fail before the download)
//   2. fetch + parse the page, download to staging/<jobId>.part (signing, resume, caps live in download())
//   3. validate: on-disk size == downloaded bytes, magic bytes → container (else BK_TYPE)
//   4. final name (sanitised og:title, ext from the container)
//   5. Nextcloud: ensure folder, pick a free name, chunked upload (verifies the size)
//   6. record state.slugs[slug]; the staging file is ALWAYS deleted
//
// Every failure becomes a Result with a reason code and a short fixed message. Shutdown (the caller's signal) is
// the one exception: it throws JobAbortedError so the queue keeps the job.

import { open, rm, stat } from "node:fs/promises";
import path from "node:path";

import type { download as downloadFn } from "./bunkr/download.js";
import type { detectContainer as detectContainerFn, finalName as finalNameFn } from "./bunkr/names.js";
import type { fetchAndParse as fetchAndParseFn, ParsedPage } from "./bunkr/page.js";
import type { Config } from "./config.js";
import { BunkrError, type ReasonCode } from "./errors.js";
import { errText, log as defaultLog, type Logger } from "./log.js";
import type { Nextcloud } from "./nextcloud/webdav.js";
import { JobAbortedError } from "./queue.js";

export interface Result {
  status: "ok" | "duplicate" | "error";
  /** File name (no folder) in Nextcloud. */
  file?: string;
  bytes?: number;
  seconds?: number;
  code?: ReasonCode;
  message?: string;
}

export interface JobInput {
  id: string;
  url: string;
  slug: string;
}

export interface JobDeps {
  fetchAndParse: typeof fetchAndParseFn;
  download: typeof downloadFn;
  detectContainer: typeof detectContainerFn;
  finalName: typeof finalNameFn;
  nextcloud: Pick<Nextcloud, "exists" | "ensureFolder" | "freeName" | "upload">;
  state: { getSlug(slug: string): string | undefined; setSlug(slug: string, remotePath: string): Promise<void> };
  cfg: Pick<Config, "hostRules" | "folder" | "maxBytes" | "minFreeBytes" | "attempts" | "backoffMs" | "stallMs" | "totalTimeoutMs">;
  /** DATA_DIR/staging */
  stagingDir: string;
  now?: () => number;
  log?: Logger;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/** Fixed default text per reason code (used when an error carries no usable message). */
export const REASON_TEXT: Record<ReasonCode, string> = {
  BK_BADURL: "not a Bunkr single-file link",
  BK_ALBUM: "albums aren't supported, paste the single-file links",
  BK_PARSE: "couldn't read the Bunkr page (file gone, or Bunkr changed its layout)",
  BK_SIGN: "Bunkr's signing service didn't give a download link. Try again later.",
  BK_HTTP: "Bunkr's CDN kept refusing the download. Try again later.",
  BK_TYPE: "that file isn't an allowed video (mp4/m4v/mov/mkv/webm); nothing was kept",
  BK_TOOBIG: "the file is bigger than the size limit",
  BK_DISK: "not enough free disk space for this file",
  BK_TIMEOUT: "the download stalled or took too long",
  BK_UPLOAD: "the upload to Nextcloud failed. Try again later.",
  BK_NCAUTH: "Nextcloud refused the login; check NEXTCLOUD_USER and the app password",
  BK_NCQUOTA: "the Nextcloud quota is full",
  BK_INTERNAL: "internal error (see the log)",
};

const HEAD_BYTES = 64;

async function readHead(file: string): Promise<Buffer> {
  const fh = await open(file, "r");
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** freeName() returns a path relative to the user's files root; tolerate a bare name too (joined with the folder). */
function remotePathOf(folder: string, picked: string): string {
  const p = picked.replace(/^\/+/, "");
  return p.includes("/") ? p : `${folder}/${p}`;
}

function hostOf(u: string | undefined): string | undefined {
  if (!u) return undefined;
  try {
    return new URL(u).host;
  } catch {
    return undefined;
  }
}

/** Sleeps `ms` (injectable for tests) but resolves early when `signal` fires; the caller checks the signal after. */
function sleepAbortable(sleep: ((ms: number) => Promise<void>) | undefined, ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((res) => {
    let t: NodeJS.Timeout | undefined;
    const done = () => {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      res();
    };
    signal.addEventListener("abort", done, { once: true });
    if (sleep) sleep(ms).then(done, done);
    else t = setTimeout(done, ms);
  });
}

const fail = (code: ReasonCode, message?: string): Result => ({ status: "error", code, message: message?.trim() || REASON_TEXT[code] });

/**
 * Runs one job. Never throws, except JobAbortedError when `signal` (shutdown) fires: then the staging file is removed
 * and the job should stay queued.
 */
export async function runJob(job: JobInput, deps: JobDeps, signal?: AbortSignal): Promise<Result> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? defaultLog;
  const { cfg } = deps;
  const started = now();
  const staging = path.join(deps.stagingDir, `${path.basename(job.id)}.part`);

  // One signal for everything below: shutdown OR the total job timeout.
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), cfg.totalTimeoutMs);
  const sig = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  const check = () => {
    if (signal?.aborted) throw new JobAbortedError();
    if (timeout.signal.aborted) throw new BunkrError("BK_TIMEOUT", REASON_TEXT.BK_TIMEOUT, { final: true });
  };

  try {
    // 1. dedupe
    const prev = deps.state.getSlug(job.slug);
    if (prev) {
      if (await deps.nextcloud.exists(prev)) {
        log.info(`job ${job.id}: duplicate (slug ${job.slug} already in Nextcloud)`);
        return { status: "duplicate", file: path.posix.basename(prev) };
      }
      log.info(`job ${job.id}: slug ${job.slug} was downloaded before but the file is gone; downloading again`);
    }
    check();

    // Preflight: a wrong app password or an unreachable Nextcloud fails here (BK_NCAUTH etc.) instead of after a
    // download that can be gigabytes. Step 5 ensures the folder again in case it was removed meanwhile.
    await deps.nextcloud.ensureFolder(cfg.folder);
    check();

    // 2. page (single attempt per call: retriable failures are retried here) + download
    let page: ParsedPage;
    for (let attempt = 1; ; attempt++) {
      try {
        page = await deps.fetchAndParse(job.url, cfg.hostRules, { signal: sig, fetchImpl: deps.fetchImpl, expectedSlug: job.slug });
        break;
      } catch (e) {
        if (sig.aborted || !(e instanceof BunkrError) || e.final || attempt >= cfg.attempts) throw e;
        const wait = cfg.backoffMs.length ? cfg.backoffMs[Math.min(attempt - 1, cfg.backoffMs.length - 1)]! : 0;
        log.info(`job ${job.id}: page attempt ${attempt}/${cfg.attempts} failed (${e.code}: ${e.message}); retrying in ${Math.round(wait / 1000)}s`);
        await sleepAbortable(deps.sleep, wait, sig);
        check();
      }
    }
    check();
    const pageHost = hostOf(page.finalUrl) ?? new URL(job.url).host;
    const { bytes } = await deps.download(page, {
      rules: cfg.hostRules,
      pageHost,
      dest: staging,
      maxBytes: cfg.maxBytes,
      minFreeBytes: cfg.minFreeBytes,
      attempts: cfg.attempts,
      backoffMs: cfg.backoffMs,
      stallMs: cfg.stallMs,
      deadline: started + cfg.totalTimeoutMs,
      signal: sig,
      fetchImpl: deps.fetchImpl,
      sleep: deps.sleep,
      log: (m) => log.debug(`job ${job.id}: ${m}`),
    });
    check();

    // 3. validate
    const onDisk = (await stat(staging)).size;
    if (onDisk !== bytes) throw new BunkrError("BK_HTTP", "the download was incomplete. Try again later.");
    const container = deps.detectContainer(await readHead(staging));
    if (!container) throw new BunkrError("BK_TYPE", REASON_TEXT.BK_TYPE, { final: true });

    // 4. name
    const name = deps.finalName(page.title, job.slug, container.ext);

    // 5. upload
    await deps.nextcloud.ensureFolder(cfg.folder);
    const remote = remotePathOf(cfg.folder, await deps.nextcloud.freeName(cfg.folder, name));
    check();
    await deps.nextcloud.upload(staging, remote, { signal: sig });

    // 6. record. Point of no return: once upload() resolved the file IS in Nextcloud, so it is recorded even when
    // the job timeout or a shutdown fired meanwhile (otherwise a rerun would store a second copy as "name (2)").
    await deps.state.setSlug(job.slug, remote);
    // Shutdown during the last step: keep the job queued; after the restart dedupe answers it as `duplicate`.
    if (signal?.aborted) throw new JobAbortedError();
    const seconds = Math.max(0, Math.round((now() - started) / 1000));
    log.info(`job ${job.id}: ok, ${bytes} bytes in ${seconds}s`);
    return { status: "ok", file: path.posix.basename(remote), bytes, seconds };
  } catch (e) {
    if (e instanceof JobAbortedError || signal?.aborted) {
      log.info(`job ${job.id}: aborted (shutdown)`);
      throw e instanceof JobAbortedError ? e : new JobAbortedError();
    }
    if (timeout.signal.aborted && !(e instanceof BunkrError && e.code === "BK_TIMEOUT")) {
      log.warn(`job ${job.id}: BK_TIMEOUT after ${Math.round(cfg.totalTimeoutMs / 60_000)} min`);
      return fail("BK_TIMEOUT");
    }
    if (e instanceof BunkrError) {
      log.warn(`job ${job.id}: ${e.code}: ${e.message}`);
      return fail(e.code, e.message);
    }
    log.error(`job ${job.id}: internal error: ${e instanceof Error ? (e.stack ?? e.message) : errText(e)}`);
    return fail("BK_INTERNAL");
  } finally {
    clearTimeout(timer);
    await rm(staging, { force: true }).catch((e) => log.error(`job ${job.id}: could not delete the staging file: ${errText(e)}`));
  }
}
