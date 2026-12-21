import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError } from "../config.ts";
import { LEVELING_CONFIG } from "../leveling/config.ts";
import { createLogger } from "../log.ts";
import { Store } from "../store.ts";
import { Youtube } from "../voice/youtube.ts";
import { Allowance } from "./allowance.ts";
import { loadWebConfig, type WebConfig } from "./config.ts";
import { DiscordOAuth } from "./discord-oauth.ts";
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
const clips = store.voice();
const previewDir = join(tmpdir(), "usher-previews");
await rm(previewDir, { recursive: true, force: true });
const server = createWebServer({
  signIn: new DiscordOAuth({
    clientId: config.discordClientId,
    clientSecret: config.discordClientSecret,
    redirectUri: `${config.publicUrl}/auth/callback`,
    guildId: LEVELING_CONFIG.guildId,
  }),
  sessionSecret: config.discordClientSecret,
  ownerId: config.ownerId,
  allowance: new Allowance({
    leveling: store.leveling(),
    ledger: store.usage(),
    soundsOwnedBy: (userId) => clips.soundsOwnedBy(userId),
    guildId: LEVELING_CONFIG.guildId,
    ownerId: config.ownerId,
    timeZone: config.timeZone,
  }),
  clips,
  sounds: new SoundLibrary({ dir: config.soundsDir }),
  settings: store,
  editor: new AudioEditor({ previewDir }),
  voiceControl:
    config.voiceControl === undefined
      ? undefined
      : new VoiceControlClient(config.voiceControl.url, config.voiceControl.token),
  youtube: new Youtube({ log: log.child("youtube") }),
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
