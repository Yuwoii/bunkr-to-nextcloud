// Entry point: load config (fail fast), start the bot, stop cleanly on SIGTERM/SIGINT.

import { BunkrBot } from "./bot.js";
import { loadConfig, type Config } from "./config.js";

let cfg: Config;
try {
  cfg = loadConfig();
} catch (e) {
  console.error(`[bot] configuration error: ${(e as Error)?.message ?? e}`);
  process.exit(1);
}

const bot = new BunkrBot(cfg);
const redact = (s: string) => s.split(cfg.discordToken).join("<token>");

process.on("unhandledRejection", (e) => console.error("[bot] unhandled rejection:", redact(String((e as Error)?.stack ?? e))));
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.once(sig, () => {
    console.log(`[bot] ${sig}, shutting down`);
    bot.stop().finally(() => process.exit(0));
  });
}

bot.start().catch((e) => {
  console.error("[bot] failed to start:", redact(String((e as Error)?.message ?? e)));
  process.exit(1);
});
