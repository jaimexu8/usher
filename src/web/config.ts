import { join } from "node:path";
import {
  ConfigError,
  optional,
  optionalNumber,
  optionalUrl,
  required,
  type Env,
} from "../config.ts";
import { LEVELING_CONFIG } from "../leveling/config.ts";

export interface WebConfig {
  readonly host: string;
  readonly port: number;
  readonly publicUrl: string;
  readonly discordClientId: string;
  readonly discordClientSecret: string;
  readonly ownerId: string;
  readonly dataDir: string;
  readonly soundsDir: string;
  readonly recordingsDir: string;
  readonly timeZone: string;
  readonly voiceControl: { readonly url: string; readonly token: string } | undefined;
}

export function loadWebConfig(env: Env): WebConfig {
  const discordClientId = required(env, "DISCORD_CLIENT_ID");
  const ownerId = required(env, "WEB_OWNER_ID");
  for (const [key, value] of [
    ["DISCORD_CLIENT_ID", discordClientId],
    ["WEB_OWNER_ID", ownerId],
  ] as const) {
    if (!/^\d{17,20}$/.test(value)) {
      throw new ConfigError(`${key} must be a Discord ID (17-20 digits), got "${value}"`);
    }
  }
  const discordClientSecret = required(env, "DISCORD_CLIENT_SECRET");
  if (discordClientSecret.length < 16) {
    throw new ConfigError("DISCORD_CLIENT_SECRET looks too short");
  }
  const publicUrl = (optionalUrl(env, "WEB_PUBLIC_URL") ?? "https://usher.jaimexu.dev").replace(
    /\/+$/,
    "",
  );
  const dataDir = optional(env, "DATA_DIR") ?? "data";
  const voiceControlUrl = optionalUrl(env, "VOICE_CONTROL_URL");
  const voiceControlToken = optional(env, "VOICE_CONTROL_TOKEN");
  if ((voiceControlUrl === undefined) !== (voiceControlToken === undefined)) {
    throw new ConfigError("set both VOICE_CONTROL_URL and VOICE_CONTROL_TOKEN, or neither");
  }
  return {
    host: optional(env, "WEB_HOST") ?? "0.0.0.0",
    port: Math.trunc(optionalNumber(env, "WEB_PORT", 8080, 1, 65535)),
    publicUrl,
    discordClientId,
    discordClientSecret,
    ownerId,
    dataDir,
    soundsDir: optional(env, "SOUNDS_DIR") ?? "sounds",
    recordingsDir: optional(env, "RECORDINGS_DIR") ?? join(dataDir, "recordings"),
    timeZone: LEVELING_CONFIG.weeklyTimeZone,
    voiceControl:
      voiceControlUrl === undefined || voiceControlToken === undefined
        ? undefined
        : { url: voiceControlUrl, token: voiceControlToken },
  };
}
