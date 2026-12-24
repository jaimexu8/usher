import { join } from "node:path";
import { normalizeChannelName } from "./discord/channels.ts";
import { DEFAULT_WELCOME_CHANNEL } from "./discord/members.ts";
import { DEFAULT_PLAYER_LOG_CHANNEL } from "./discord/player-log.ts";

export interface AlertHttpConfig {
  host: string;
  port: number;
  token: string;
}

export interface VoiceControlConfig {
  host: string;
  port: number;
  token: string;
}

export interface Config {
  discordToken: string;
  guildId: string;
  counterChannelId: string;
  statusChannelId: string;
  adminLogChannelId: string | undefined;
  joinFeedChannelId: string | undefined;
  playerLogChannelName: string;
  joinRoleId: string | undefined;
  welcomeChannelName: string;
  managementUrl: string;
  managementSecret: string;
  containerUrl: string | undefined;
  rcon: { host: string; port: number; password: string } | undefined;
  sparkActivityPath: string | undefined;
  serverLogPath: string | undefined;
  tpsAlertThreshold: number;
  tpsCheckIntervalMs: number;
  tpsAlertCooldownMs: number;
  alertHttp: AlertHttpConfig | undefined;
  voiceControl: VoiceControlConfig | undefined;
  serverName: string;
  javaAddress: string;
  bedrockAddress: string | undefined;
  dataDir: string;
  soundsDir: string;
  recordingsDir: string;
  incomingDir: string;
  whisperUrl: string | undefined;
}

export class ConfigError extends Error {}

export type Env = Readonly<Record<string, string | undefined>>;

export function optional(env: Env, key: string): string | undefined {
  const value = env[key]?.trim();
  return value === "" ? undefined : value;
}

export function required(env: Env, key: string): string {
  const value = optional(env, key);
  if (value === undefined) throw new ConfigError(`${key} is not set`);
  return value;
}

function checkId(key: string, value: string): string {
  if (!/^\d{17,20}$/.test(value)) {
    throw new ConfigError(`${key} must be a Discord ID (17-20 digits), got "${value}"`);
  }
  return value;
}

function requiredId(env: Env, key: string): string {
  return checkId(key, required(env, key));
}

function optionalId(env: Env, key: string): string | undefined {
  const value = optional(env, key);
  return value === undefined ? undefined : checkId(key, value);
}

export function optionalNumber(
  env: Env,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = optional(env, key);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new ConfigError(`${key} must be a number between ${min} and ${max}, got "${raw}"`);
  }
  return value;
}

export function optionalUrl(env: Env, key: string): string | undefined {
  const value = optional(env, key);
  if (value !== undefined && !URL.canParse(value)) {
    throw new ConfigError(`${key} must be a URL, got "${value}"`);
  }
  return value;
}

export function loadConfig(env: Env): Config {
  const managementUrl = required(env, "MC_MANAGEMENT_URL");
  if (!/^wss?:\/\//.test(managementUrl)) {
    throw new ConfigError("MC_MANAGEMENT_URL must start with ws:// or wss://");
  }
  const managementSecret = required(env, "MC_MANAGEMENT_SECRET");
  if (!/^[A-Za-z0-9]{40}$/.test(managementSecret)) {
    throw new ConfigError("MC_MANAGEMENT_SECRET must be 40 letters or digits");
  }
  const rawPlayerLogChannelName = optional(env, "PLAYER_LOG_CHANNEL_NAME");
  const playerLogChannelName =
    rawPlayerLogChannelName === undefined
      ? DEFAULT_PLAYER_LOG_CHANNEL
      : normalizeChannelName(rawPlayerLogChannelName);
  if (playerLogChannelName === "") {
    throw new ConfigError("PLAYER_LOG_CHANNEL_NAME must not be empty");
  }
  const welcomeChannelName = normalizeChannelName(
    optional(env, "WELCOME_CHANNEL_NAME") ?? DEFAULT_WELCOME_CHANNEL,
  );
  if (welcomeChannelName === "") {
    throw new ConfigError("WELCOME_CHANNEL_NAME must not be empty");
  }
  const rconPassword = optional(env, "MC_RCON_PASSWORD");
  const rconHost = optional(env, "MC_RCON_HOST") ?? "minecraft";
  const rconPort = Math.trunc(optionalNumber(env, "MC_RCON_PORT", 25575, 1, 65535));
  const tpsAlertThreshold = optionalNumber(env, "TPS_ALERT_THRESHOLD", 15, 0.1, 20);
  const tpsCheckIntervalMs = optionalNumber(env, "TPS_CHECK_INTERVAL_SECONDS", 30, 5, 3600) * 1_000;
  const tpsAlertCooldownMs =
    optionalNumber(env, "TPS_ALERT_COOLDOWN_SECONDS", 900, 30, 86400) * 1_000;
  const alertToken = optional(env, "ALERT_TOKEN");
  const alertHttpHost = optional(env, "ALERT_HTTP_HOST") ?? "0.0.0.0";
  const alertHttpPort = Math.trunc(optionalNumber(env, "ALERT_HTTP_PORT", 1790, 1, 65535));
  if (alertToken !== undefined && alertToken.length < 16) {
    throw new ConfigError("ALERT_TOKEN must be at least 16 characters");
  }
  const voiceControlToken = optional(env, "VOICE_CONTROL_TOKEN");
  if (voiceControlToken !== undefined && voiceControlToken.length < 16) {
    throw new ConfigError("VOICE_CONTROL_TOKEN must be at least 16 characters");
  }
  const voiceControlPort = Math.trunc(optionalNumber(env, "VOICE_CONTROL_PORT", 1791, 1, 65535));
  const dataDir = optional(env, "DATA_DIR") ?? "data";
  return {
    discordToken: required(env, "DISCORD_TOKEN"),
    guildId: requiredId(env, "DISCORD_GUILD_ID"),
    counterChannelId: requiredId(env, "COUNTER_CHANNEL_ID"),
    statusChannelId: requiredId(env, "STATUS_CHANNEL_ID"),
    adminLogChannelId: optionalId(env, "ADMIN_LOG_CHANNEL_ID"),
    joinFeedChannelId: optionalId(env, "JOIN_FEED_CHANNEL_ID"),
    playerLogChannelName,
    joinRoleId: optionalId(env, "JOIN_ROLE_ID"),
    welcomeChannelName,
    managementUrl,
    managementSecret,
    containerUrl: optionalUrl(env, "MC_CONTAINER_URL"),
    rcon:
      rconPassword === undefined
        ? undefined
        : { host: rconHost, port: rconPort, password: rconPassword },
    sparkActivityPath: optional(env, "SPARK_ACTIVITY_PATH"),
    serverLogPath: optional(env, "MC_LOG_PATH"),
    tpsAlertThreshold,
    tpsCheckIntervalMs,
    tpsAlertCooldownMs,
    alertHttp:
      alertToken === undefined
        ? undefined
        : { host: alertHttpHost, port: alertHttpPort, token: alertToken },
    voiceControl:
      voiceControlToken === undefined
        ? undefined
        : { host: "0.0.0.0", port: voiceControlPort, token: voiceControlToken },
    serverName: optional(env, "SERVER_NAME") ?? "Minecraft",
    javaAddress: required(env, "JAVA_ADDRESS"),
    bedrockAddress: optional(env, "BEDROCK_ADDRESS"),
    dataDir,
    soundsDir: optional(env, "SOUNDS_DIR") ?? "sounds",
    recordingsDir: optional(env, "RECORDINGS_DIR") ?? join(dataDir, "recordings"),
    incomingDir: optional(env, "INCOMING_DIR") ?? join(dataDir, "incoming"),
    whisperUrl: optionalUrl(env, "WHISPER_URL"),
  };
}
