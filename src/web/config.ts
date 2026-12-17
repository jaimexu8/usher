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
  readonly password: string;
  readonly dataDir: string;
  readonly soundsDir: string;
  readonly recordingsDir: string;
  readonly timeZone: string;
  readonly voiceControl: { readonly url: string; readonly token: string } | undefined;
}

export function loadWebConfig(env: Env): WebConfig {
  const password = required(env, "WEB_PASSWORD");
  if (password.length < 8) {
    throw new ConfigError("WEB_PASSWORD must be at least 8 characters");
  }
  const dataDir = optional(env, "DATA_DIR") ?? "data";
  const voiceControlUrl = optionalUrl(env, "VOICE_CONTROL_URL");
  const voiceControlToken = optional(env, "VOICE_CONTROL_TOKEN");
  if ((voiceControlUrl === undefined) !== (voiceControlToken === undefined)) {
    throw new ConfigError("set both VOICE_CONTROL_URL and VOICE_CONTROL_TOKEN, or neither");
  }
  return {
    host: optional(env, "WEB_HOST") ?? "0.0.0.0",
    port: Math.trunc(optionalNumber(env, "WEB_PORT", 8080, 1, 65535)),
    password,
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
