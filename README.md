# usher

Discord bot for monitoring and managing a Minecraft server over the Minecraft Server Management Protocol (JSON-RPC 2.0 over WebSocket).

## Features

- **Live status embed** — maintains a single auto-updated status message showing server availability, Java/Bedrock addresses, Minecraft version, and online players with skin icons and session times.
- **Voice channel player counter** — renames a locked voice channel to `Online: X / Y` (or `Server offline`), coalescing updates within Discord's channel rename rate limits.
- **Player join/leave log** — posts player joins and leaves to `#player-log` (or a configured channel ID) with each player's skin face icon and username.
- **Skin face emojis** — fetches skins from Mojang (Java Edition) and GeyserMC (Bedrock/Floodgate), renders the 8x8 face + hat layer, and uploads them as Discord application emojis.
- **Playtime & history** — tracks first seen, last seen, active sessions, and total playtime in SQLite (`data/usher.db`).
- **Admin log** — optionally reports server start, stop, connection outages, and `/mc` admin actions to a private channel.

## Slash Commands

| Command                      | Description                                                          | Access        |
| ---------------------------- | -------------------------------------------------------------------- | ------------- |
| `/online`                    | Show who is currently on the server                                  | Everyone      |
| `/join`                      | Show Java and Bedrock connection instructions                        | Everyone      |
| `/player <name>`             | Show last seen, first joined, and total playtime (with autocomplete) | Everyone      |
| `/mc kick <player> [reason]` | Kick an online player                                                | Manage Server |
| `/mc ban <player> [reason]`  | Ban a player (and kick if online)                                    | Manage Server |
| `/mc pardon <player>`        | Unban a player                                                       | Manage Server |
| `/mc say <message>`          | Broadcast a message in game                                          | Manage Server |

## Setup

### Discord Bot Permissions

Create an application in the Discord Developer Portal (no privileged intents are required; the bot only uses the `Guilds` intent) and grant the bot:

- **View Channel** on all configured channels
- **Send Messages** & **Embed Links** in the status channel
- **Send Messages** in `#player-log` (and the admin log channel, if used)
- **Manage Channels** on the counter voice channel (deny **Connect** for `@everyone`)

### Configuration

Copy `.env.example` to `.env` and fill in your values:

```bash
cp .env.example .env
chmod 600 .env
```

| Variable                  | Required | Default      | Description                                                                            |
| ------------------------- | -------- | ------------ | -------------------------------------------------------------------------------------- |
| `DISCORD_TOKEN`           | Yes      | —            | Discord bot token                                                                      |
| `DISCORD_GUILD_ID`        | Yes      | —            | Target Discord server (guild) ID                                                       |
| `COUNTER_CHANNEL_ID`      | Yes      | —            | Voice channel ID renamed with the player count                                         |
| `STATUS_CHANNEL_ID`       | Yes      | —            | Text channel ID for the live status embed                                              |
| `MC_MANAGEMENT_URL`       | Yes      | —            | WebSocket URL (`ws://` or `wss://`) of the Minecraft management server                 |
| `MC_MANAGEMENT_SECRET`    | Yes      | —            | 40-character alphanumeric bearer secret for the management server                      |
| `JAVA_ADDRESS`            | Yes      | —            | Java Edition server address shown in status and `/join`                                |
| `BEDROCK_ADDRESS`         | No       | —            | Optional Bedrock Edition `host:port` address                                           |
| `SERVER_NAME`             | No       | `Minecraft`  | Display name shown in embeds and `/join`                                               |
| `ADMIN_LOG_CHANNEL_ID`    | No       | —            | Optional text channel ID for server lifecycle and `/mc` audit logs                     |
| `JOIN_FEED_CHANNEL_ID`    | No       | —            | Optional explicit text channel ID for player join/leave logs                           |
| `PLAYER_LOG_CHANNEL_NAME` | No       | `player-log` | Text channel name used for player join/leave logs when `JOIN_FEED_CHANNEL_ID` is unset |
| `DATA_DIR`                | No       | `data`       | Directory where `usher.db` is stored (`/data` in Docker)                               |
| `HOST_UID` / `HOST_GID`   | No       | `1000`       | UID/GID used by Docker Compose so `./data` stays owned by the host user                |

### Running with Docker Compose

`docker-compose.yml` expects the external Docker network `trapaholics_mc` (where the Minecraft management endpoint is reachable):

```bash
docker compose up -d --build
```

### Running Locally

Requires **Node.js >= 24** (for native TypeScript execution and `node:sqlite`):

```bash
npm ci
npm start
```

## Development

```bash
npm run typecheck    # TypeScript type check
npm run lint         # ESLint (strict type-checked)
npm run format:check # Prettier formatting check
npm test             # Node.js test runner
npm run check        # Run all of the above
```

## Project Layout

```text
src/
  index.ts              Entrypoint and signal handling
  config.ts             Environment variable parsing and validation
  bot.ts                Bot orchestration and Minecraft -> Discord event wiring
  store.ts              SQLite persistence (players, sessions, skins, emojis, kv)
  coalescer.ts          Rate-limit and error-backoff coalescer
  format.ts             Duration formatting
  log.ts                Scoped console logger
  discord/
    commands.ts         Slash command definitions and handlers
    counter.ts          Voice channel player counter
    faces.ts            Application emoji skin-face cache
    player-log.ts       #player-log join/leave feed and channel resolver
    status.ts           Live status embed renderer and message manager
  mc/
    rpc.ts              JSON-RPC 2.0 WebSocket client with reconnect/backoff
    server.ts           Minecraft server state sync and event emitter
  skins/
    textures.ts         Mojang and GeyserMC skin lookups
    face.ts             PNG face + hat renderer
test/                   Unit tests
```
