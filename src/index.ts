// Entry point.
//   node dist/index.js              Discord bot: queue links from the channel, download, upload, reply
//   node dist/index.js fetch <url>  one-shot CLI: same runJob without Discord, prints the result as one JSON line
//                                   (exit 0 ok/duplicate, 1 error)
// Both modes take the exclusive DATA_DIR/.lock, wipe DATA_DIR/staging and keep DATA_DIR/heartbeat fresh.

import { download } from "./bunkr/download.js";
import { detectContainer, finalName } from "./bunkr/names.js";
import { fetchAndParse } from "./bunkr/page.js";
import { BunkrBot } from "./bot.js";
import { USAGE, loadConfig, parseArgs, type Config } from "./config.js";
import { runJob, type JobDeps, type Result } from "./job.js";
import { parseBunkrLinks } from "./links.js";
import { errText, log, setLevel, setSecrets, setWriters } from "./log.js";
import { Nextcloud } from "./nextcloud/webdav.js";
import {
  JobAbortedError,
  JobQueue,
  LockedError,
  StateStore,
  acquireLock,
  importV1State,
  assertWritableDir,
  startHeartbeat,
  wipeStaging,
  type DataLock,
} from "./queue.js";

/** Hard cap for shutdown: whatever is still running after this is cut off. */
const SHUTDOWN_HARD_MS = 9_500;

process.on("unhandledRejection", (e) => log.error("unhandled rejection:", e));

async function prepare(cfg: Config): Promise<{ lock: DataLock; stagingDir: string; state: StateStore; stopHeartbeat: () => void; deps: JobDeps }> {
  await assertWritableDir(cfg.dataDir);
  const lock = await acquireLock(cfg.dataDir);
  let stagingDir: string;
  let state: StateStore;
  try {
    stagingDir = await wipeStaging(cfg.dataDir);
    state = new StateStore(cfg.dataDir);
    await state.load();
    await importV1State(cfg.dataDir, cfg.folder, state);
  } catch (e) {
    await lock.release();
    throw e;
  }
  const stopHeartbeat = startHeartbeat(cfg.dataDir, lock);
  const nextcloud = new Nextcloud({
    baseUrl: cfg.nextcloud.url,
    user: cfg.nextcloud.user,
    appPassword: cfg.nextcloud.appPassword,
    chunkBytes: cfg.chunkBytes,
    attempts: cfg.attempts,
    backoffMs: cfg.backoffMs,
    log: (m) => log.debug(`nextcloud: ${m}`),
  });
  const deps: JobDeps = { fetchAndParse, download, detectContainer, finalName, nextcloud, state, cfg, stagingDir, log };
  return { lock, stagingDir, state, stopHeartbeat, deps };
}

async function runBot(cfg: Config): Promise<void> {
  const { lock, state, stopHeartbeat, deps } = await prepare(cfg);
  const queue = new JobQueue(cfg.dataDir);
  await queue.load();
  const bot = new BunkrBot(cfg, {
    queue,
    state,
    runJob: (job, signal) => runJob({ id: job.id, url: job.url, slug: job.slug }, deps, signal),
  });

  let stopping = false;
  const shutdown = (sig: string) => {
    if (stopping) return;
    stopping = true;
    log.info(`${sig}: shutting down (the running job, if any, stays queued)`);
    setTimeout(() => {
      log.error("shutdown took too long; exiting");
      process.exit(1);
    }, SHUTDOWN_HARD_MS).unref();
    bot
      .stop()
      .catch((e) => log.error("shutdown:", errText(e)))
      .finally(async () => {
        stopHeartbeat();
        await lock.release();
        process.exit(0);
      });
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));

  log.info(`bunkr-to-nextcloud: bot mode, folder ${cfg.folder}/, ${queue.size} job(s) pending`);
  try {
    await bot.start();
  } catch (e) {
    log.error("failed to log in to Discord:", errText(e));
    stopHeartbeat();
    await lock.release();
    process.exit(1);
  }
}

async function runCli(cfg: Config, url: string): Promise<number> {
  const print = (r: Result) => process.stdout.write(JSON.stringify(r) + "\n");
  const parsed = parseBunkrLinks(url, cfg.hostRules.page);
  if (parsed.jobs.length !== 1 || parsed.errors.length) {
    const e = parsed.errors[0];
    print({ status: "error", code: e?.code === "BK_ALBUM" ? "BK_ALBUM" : "BK_BADURL", message: e?.message ?? "pass exactly one Bunkr single-file link" });
    return 1;
  }
  const link = parsed.jobs[0]!;
  let prepared: Awaited<ReturnType<typeof prepare>>;
  try {
    prepared = await prepare(cfg);
  } catch (e) {
    // Startup failures still produce exactly one JSON line on stdout (scripts parse it); details go to stderr.
    if (e instanceof LockedError) {
      log.error(e.message);
      print({ status: "error", code: "BK_INTERNAL", message: "another instance is using DATA_DIR" });
    } else {
      log.error("failed to start:", errText(e));
      print({ status: "error", code: "BK_INTERNAL", message: "could not start (see the log)" });
    }
    return 1;
  }
  const { lock, state, stopHeartbeat, deps } = prepared;
  const ac = new AbortController();
  const onSignal = () => ac.abort();
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  let result: Result;
  try {
    result = await runJob({ id: `cli-${Date.now()}`, url: link.url, slug: link.slug }, deps, ac.signal);
  } catch (e) {
    result = { status: "error", code: "BK_INTERNAL", message: e instanceof JobAbortedError ? "interrupted" : "internal error (see the log)" };
    if (!(e instanceof JobAbortedError)) log.error("fetch:", e);
  } finally {
    await state.flush();
    stopHeartbeat();
    await lock.release();
  }
  print(result);
  return result.status === "error" ? 1 : 0;
}

async function main(): Promise<void> {
  const cmd = parseArgs(process.argv.slice(2));
  if (cmd.mode === "usage") {
    process.stderr.write((cmd.error ? `${cmd.error}\n` : "") + USAGE + "\n");
    process.exit(cmd.error ? 2 : 0);
  }
  // CLI mode: stdout carries only the result line; every log line goes to stderr.
  if (cmd.mode === "cli") setWriters((l) => process.stderr.write(l + "\n"));

  let cfg: Config;
  try {
    cfg = loadConfig(process.env, cmd.mode);
  } catch (e) {
    log.error(`configuration error: ${errText(e)}`);
    if (cmd.mode === "cli") {
      process.stdout.write(JSON.stringify({ status: "error", code: "BK_INTERNAL", message: "configuration error (see the log)" }) + "\n");
    }
    process.exit(1);
  }
  setLevel(cfg.logLevel);
  setSecrets([cfg.nextcloud.appPassword, cfg.discordToken], { user: cfg.nextcloud.user, password: cfg.nextcloud.appPassword });
  for (const w of cfg.warnings) log.warn(w);

  try {
    if (cmd.mode === "cli") process.exit(await runCli(cfg, cmd.url));
    await runBot(cfg);
  } catch (e) {
    if (e instanceof LockedError) log.error(e.message);
    else log.error("failed to start:", errText(e));
    process.exit(1);
  }
}

void main();
