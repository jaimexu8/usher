import { DEFAULT_PLAYER_LOG_CHANNEL, normalizeChannelName } from "./discord/player-log.ts";

export interface Config {
  discordToken: string;
  guildId: string;
  counterChannelId: string;
  statusChannelId: string;
  adminLogChannelId: string | undefined;
  joinFeedChannelId: string | undefined;
  playerLogChannelName: string;
  managementUrl: string;
  managementSecret: string;
  serverName: string;
  javaAddress: string;
  bedrockAddress: string | undefined;
  dataDir: string;
}

export class ConfigError extends Error {}

type Env = Readonly<Record<string, string | undefined>>;

function optional(env: Env, key: string): string | undefined {
  const value = env[key]?.trim();
  return value === "" ? undefined : value;
}

function required(env: Env, key: string): string {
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
  return {
    discordToken: required(env, "DISCORD_TOKEN"),
    guildId: requiredId(env, "DISCORD_GUILD_ID"),
    counterChannelId: requiredId(env, "COUNTER_CHANNEL_ID"),
    statusChannelId: requiredId(env, "STATUS_CHANNEL_ID"),
    adminLogChannelId: optionalId(env, "ADMIN_LOG_CHANNEL_ID"),
    joinFeedChannelId: optionalId(env, "JOIN_FEED_CHANNEL_ID"),
    playerLogChannelName,
    managementUrl,
    managementSecret,
    serverName: optional(env, "SERVER_NAME") ?? "Minecraft",
    javaAddress: required(env, "JAVA_ADDRESS"),
    bedrockAddress: optional(env, "BEDROCK_ADDRESS"),
    dataDir: optional(env, "DATA_DIR") ?? "data",
  };
}
