import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError } from "../config.ts";
import { createLogger } from "../log.ts";
import { Store } from "../store.ts";
import { loadWebConfig, type WebConfig } from "./config.ts";
import { AudioEditor } from "./edit.ts";
import { createWebServer } from "./server.ts";
import { VoiceControlClient } from "./voice-control.ts";
import { SoundLibrary } from "./sounds.ts";

const log = createLogger("usher-web");

let config: WebConfig;
try {
  config = loadWebConfig(process.env);
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  log.error(`configuration error: ${error.message}`);
  process.exit(1);
}

const store = new Store(join(config.dataDir, "usher.db"));
const previewDir = join(tmpdir(), "usher-previews");
await rm(previewDir, { recursive: true, force: true });
const server = createWebServer({
  password: config.password,
  clips: store.voice(),
  sounds: new SoundLibrary({ dir: config.soundsDir }),
  settings: store,
  editor: new AudioEditor({ previewDir }),
  voiceControl:
    config.voiceControl === undefined
      ? undefined
      : new VoiceControlClient(config.voiceControl.url, config.voiceControl.token),
  recordingsDir: config.recordingsDir,
  timeZone: config.timeZone,
  log,
});

server.listen(config.port, config.host, () => {
  log.info(`listening on http://${config.host}:${config.port}`);
});

const shutdown = (signal: string) => {
  log.info(`${signal} received, shutting down`);
  server.close(() => {
    store.close();
    process.exit(0);
  });
  server.closeAllConnections();
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
