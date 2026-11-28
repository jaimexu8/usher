import { Bot } from "./bot.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { createLogger } from "./log.ts";

const log = createLogger();

let bot: Bot;
try {
  bot = new Bot(loadConfig(process.env), log);
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  log.error(`configuration error: ${error.message}`);
  process.exit(1);
}

const shutdown = (signal: string) => {
  log.info(`${signal} received, shutting down`);
  bot.stop().then(
    () => process.exit(0),
    (error: unknown) => {
      log.error("shutdown failed", error);
      process.exit(1);
    },
  );
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

try {
  await bot.start();
} catch (error) {
  log.error("startup failed", error);
  await bot.stop();
  process.exit(1);
}
