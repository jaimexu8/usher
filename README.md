# usher

Discord bot for monitoring and managing a Minecraft server over the Minecraft Server Management Protocol (JSON-RPC 2.0 over WebSocket).

## Features

- **Live status embed** — maintains a single auto-updated status message showing server availability, Java/Bedrock addresses, Minecraft version, and online players with skin icons and session times.
- **Voice channel player counter** — renames a locked voice channel to `Online: X / Y` (or `Server offline`), coalescing updates within Discord's channel rename rate limits.
- **Player join/leave/death log** — posts player joins, leaves, and deaths to `#player-log` (or a configured channel ID) with each player's skin face icon and username. A join is announced at most once per 6 hours per player, a leave only when that session's join was announced, a death at most once per 10 minutes per player, and never a third death in a row from the same player. Deaths are read from the server's `latest.log` (`MC_LOG_PATH`).
- **Member roles, nicknames, and welcome** — gives every new member the `JOIN_ROLE_ID` role and posts "Welcome @user to little st james" in `#welcome`. Tracks each member's roles and nickname in SQLite and restores them when the member leaves and rejoins, including joins that happen while the bot is offline. Bot accounts are ignored.
- **Skin face emojis** — fetches skins from Mojang (Java Edition) and GeyserMC (Bedrock/Floodgate), renders the 8x8 face + hat layer, and uploads them as Discord application emojis.
- **Playtime & history** — tracks first seen, last seen, active sessions, and total playtime in SQLite (`data/usher.db`).
- **Admin log** — optionally reports server start, stop, connection outages, low-TPS alerts (with Spark health + profiler URLs and per-world entity counts), `/mc` admin actions, and host backup alerts (via a localhost HTTP API) to a private channel.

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
| `/mc health`                 | Check TPS, top entities, and generate Spark health + profiler links  | Manage Server |
| `/mc start`                  | Start the server                                                     | Bot owner     |
| `/mc stop`                   | Save and stop the server; it stays off until `/mc start`             | Bot owner     |
| `/mc restart`                | Save and restart the server                                          | Bot owner     |

`/mc start`, `/mc stop`, and `/mc restart` work only for Discord user `276153117651894285` (`SERVER_POWER_USER_ID` in `src/discord/commands.ts`); Discord shows them to everyone who can see `/mc`, but the bot refuses anyone else. They go through the `docker-proxy` service, which lets the bot start, stop, and restart the `minecraft` container and blocks every other Docker request. A stop gives the server up to 60 seconds to save before it is killed.

## Leveling System (Guild `401520007227506698`)

An isolated XP and leveling system runs only in guild `401520007227506698` (not registered or active in `DISCORD_GUILD_ID`).

### XP Rules & Level Curve

- **Text messages**: `15 XP` with a `30s` per-user cooldown (all text channels included, bots ignored).
- **Links & media** (attachments or URLs): `30 XP` with an independent `60s` per-user cooldown (falls back to regular text XP if the media cooldown is active and text cooldown is ready).
- **Reactions received**: `5 XP` to the message author (live reactions ignore bots, self-reactions, and duplicate toggles).
- **Voice channels**: Outside the server AFK channel, when at least 2 eligible users (non-bot, not self-muted, not self-deafened) are in the call, each eligible user earns `eligibleCount - 1` XP per minute. Duo calls (exactly 2 eligible users) are capped at 3 hours (180 minutes) per day per user; calls with 3 or more eligible users are uncapped.
- **Voice presence**: Usher sits unmuted and undeafened in whichever voice channel has the most people (bots and the server AFK channel excluded), moving as people move, leaving when no one is in voice, automatically rejoining if disconnected or dragged elsewhere, and never counts toward voice XP.
- **Level curve**: `round(0.5 * L^2 + 20 * L + 100)` XP to advance from level `L` to `L + 1`.
- **Notifications** (silent mentions, no user ping):
  - Regular level-ups are announced in channel `783199093232762882`.
  - Reaching a milestone title threshold posts only the milestone message in channel `434136230406651905`.
- **Daily Top 5 graphic**: Posted every day at 12:00 AM `America/New_York` in channel `783199093232762882` for the previous day's 12:00 AM to 12:00 AM window.
- **Weekly Top 5 graphic**: Posted every Sunday at 12:00 PM `America/New_York` in channel `434136230406651905`.

### Leveling Slash Commands

| Command                         | Description                                                                                      | Access        |
| ------------------------------- | ------------------------------------------------------------------------------------------------ | ------------- |
| `/rank [user]`                  | Render a dark PNG rank card with level, milestone title, progress bar, weekly XP, and voice time | Everyone      |
| `/leaderboard [period]`         | All-time (paginated, grouped under milestone titles) or This week (top 10)                       | Everyone      |
| `/daily`                        | Post today's top 5 XP recap graphic                                                              | Everyone      |
| `/weekly`                       | Post this week's top 5 XP recap graphic                                                          | Everyone      |
| `/monthly`                      | Post this month's top 5 XP recap graphic                                                         | Everyone      |
| `/title list`                   | List all configured milestone levels and titles                                                  | Manage Server |
| `/title set <level> <name>`     | Set or rename the milestone title unlocked at `level` (0-1000, updates SQLite immediately)       | Manage Server |
| `/title remove <level>`         | Remove the milestone title at `level`                                                            | Manage Server |
| `/weekly-recap [period] [post]` | Preview (`post: false`) or publicly post (`post: true`) the weekly top 5 graphic                 | Manage Server |

### Titles & Historical Backfill

Default milestone titles are tracked in `src/leveling/titles.json` (every 10 levels from 10 to 100) and seeded into SQLite (`leveling_titles`) on startup with `INSERT OR IGNORE`. Changes made with `/title set` or `/title remove` take effect immediately in SQLite; mirror final names in `src/leveling/titles.json` to keep the repo in sync.

To scan historical messages/reactions, inspect curve distributions, or apply starting XP and levels silently:

```bash
npm run leveling:backfill -- --scan --analyze
npm run leveling:backfill -- --analyze --curve 0.5,20,100
npm run leveling:backfill -- --apply
```

### Voice Channel Soundboard, Music & Recording

The bot is in voice whenever anyone is (`src/leveling/voice-anchor.ts`), always in the voice channel with the most non-bot members, not counting the server AFK channel or channels it cannot join. On a tie it stays where it is. It joins as soon as someone enters a voice channel and leaves as soon as the last person leaves. It undoes any server mute or server deafen on itself as soon as it happens, and, while there:

- **Soundboard**: plays a file from `sounds/` or any folder under it (`.mp3`, `.wav`, `.ogg`, `.opus`, `.m4a`, `.aac`, `.flac`, `.webm`) when someone presses **Play in voice** on the site. Nothing plays on its own. Playback is loudness-normalized with ffmpeg (installed in the Docker image; install it yourself to run locally). Files in `sounds/` are gitignored.
- **Music**: plays a queue of YouTube videos added from the site's Music tab. `yt-dlp` (pinned in the Dockerfile, using Node as its JavaScript runtime) streams the audio into the same ffmpeg pipeline. Sounds and music use separate audio players (`src/voice/output.ts`): a sound takes the voice connection while it plays, which pauses the music, and the music resumes where it left off when the sound ends. If the bot leaves voice mid-song, the song starts over the next time it joins. The queue, loop and shuffle modes, volume, and the last 20 played songs live in the bot's memory (`src/voice/music.ts`), so a restart clears them. YouTube makes downloads wait about 5 seconds after a video is looked up, so the bot looks up the next song while the current one plays (`YoutubeAudio` in `src/voice/youtube.ts`) and it starts in under a second; a song added while nothing is playing takes up to about 8 seconds to start. ffmpeg hands music to the bot as raw PCM, and `src/voice/live-volume.ts` applies the volume and encodes each 20 ms Opus packet (with `opusscript`) only when discord.js asks for it, so at most about 40 ms of audio sits past the volume step and changes are heard right away. Seeking restarts the stream at the new spot through ffmpeg, which takes under a second.
- **Recording** (off by default): only the owner can turn it on or off, from the Recordings tab. The setting is stored in SQLite (`recording:enabled` in `kv`) and applied by the bot right away. While it's off, nothing is captured. Existing recordings stay on the site and on disk.
- **Voice clips**: Discord delivers each member's audio as a separate stream, so every member gets their own clips with no one else mixed in. A clip starts when a member speaks and ends after 1 second of silence (long speech is split every 5 minutes). Clips with under 0.5 seconds of speech are dropped, and bots are ignored. New clips are Ogg Opus files in `data/incoming/`, queued in SQLite (`voice_queue`).
- **Transcripts**: each queued clip is sent to the `whisper` service (whisper.cpp `large-v3-turbo` on the discrete GPU through Vulkan, with Silero voice activity detection). Clips with no speech are deleted. The rest are trimmed to the speech whisper found (keeping 0.4s before and 0.6s after, so fan noise before someone talks is cut), moved to `data/recordings/<username>-<user id>/<UTC timestamp>.ogg`, and only then listed in `voice_clips` and on the site. The queue survives restarts, so nothing is lost while whisper is down.

### Web UI (`usher.jaimexu.dev`)

The `web` service (`src/web/`) is a small site reachable from anywhere through the GCP relay. Everyone signs in with Discord. The owner (`WEB_OWNER_ID`) can do everything below; other members get a limited view (see [Members, gold, and limits](#members-gold-and-limits)):

- **Sounds**: drag and drop audio files (up to 25 MB, checked with ffprobe) into `sounds/`. Play, rename, edit, or delete any sound, including those in `sounds/recorded/`. Each sound remembers who added it (`sound_owners`, follows renames). **Play in voice** on any sound plays it in the channel immediately, and **Stop sound in voice** cuts it off. Both go through the bot's control API (`src/voice/control-http.ts`, port 1791 on the compose network only, Bearer `VOICE_CONTROL_TOKEN`).
- **Music**: paste a YouTube video or playlist link (playlists add their first 50 videos), or type a search. Results look like YouTube's: thumbnail with duration, title, channel, views, and a description snippet, 20 at a time with "Show more results" up to 100. Clicking a thumbnail plays a YouTube embed preview in place (youtube-nocookie.com, allowed by the CSP `frame-src`). Live streams and videos over 15 minutes are skipped, and the queue holds up to 200 songs. Lookups run `yt-dlp` in the web container, one at a time per person, and search results are remembered for an hour so adding one is instant. The player shows the thumbnail, progress, and who added the song, with shuffle, previous (restarts the song if it is past 5 seconds), pause, skip, loop (off, queue, or one song), seek, and volume. Below it are the queue and the recently played songs, which can be added again. The page updates live by long polling the bot (`GET /api/music?after=<version>`). The owner can also reorder and clear the queue.
- **Recording toggle**: the owner's switch at the top of the Recordings tab turns voice recording on or off. If the bot can't be reached, the setting is still saved and takes effect when the bot restarts.
- **Recordings**: every clip with the member's avatar, username, time, duration, and transcript. Filter by member, play, edit, delete (removes the file), or **Add to sounds**, which copies the clip to `sounds/recorded/` as `username - dd-mm-yy HH.MM - <short transcript...>.ogg` (times in America/New_York; `/` and `:` are not allowed in file names, so the date uses `-` and the time uses `.`).
- **Favorites**: the star on any sound or recording pins it to the top of its list. Sound favorites are stored by path in `sound_favorites` and follow renames; recording favorites are a column on `voice_clips`.
- **Editing**: the editor trims a clip or sound in place (drag the handles on the waveform, or type start and end times; Enter saves). Background noise removal uses DeepFilterNet 3 (`deep-filter`, a neural speech enhancer built into the image): Reduce caps suppression at 18 dB so voices stay natural, Strong removes as much as it can and adds a post-filter. It separates speech from fans, keyboards, and hiss well, but it keeps other people's voices, and a loud electrical hum can garble Strong. Files longer than 15 minutes can't be denoised. A speech clarity chain (high-pass, presence EQ, compression) is also available. Preview renders the result to `/tmp` so you can hear it before saving; saving re-encodes the file in its own format.

Sign-in is Discord OAuth (`identify` and `guilds.members.read` scopes): only members of guild `401520007227506698` get in, checked at each sign-in. The session cookie lasts 7 days and is signed with a key derived from `DISCORD_CLIENT_SECRET`, so rotating the secret signs everyone out. Ten failed sign-ins from one IP lock it out for 15 minutes.

#### Members, gold, and limits

Members other than the owner can listen to everything on the site, **play** a sound in voice, **add** a recording to sounds, **delete** a recording that is not already in sounds, **upload** sounds, **queue music** (free), and **skip** songs. They can rename, edit, and delete only sounds they added; existing sounds with no recorded owner belong to the owner. Anyone can pause, shuffle, loop, and change the volume, but only the person who added the current song (or the owner) can seek or go back from it. They can't favorite sounds, stop a sound, reorder or clear the music queue, or change the recording toggle, and their plays never cut off a sound that is already playing (the request is refused and not charged).

How many sounds a member can keep scales with level: `max(1, round(10 * scale))`, so 10 at the top level and at least 1. Uploads and recordings added to sounds both count, deleting one frees a slot, and gold can't raise the cap. Skipping or removing your own song is always free.

Free uses scale with level against the highest level in the server, not counting the owner (`scale = level / topLevel`, so level 0 gets nothing):

| Action              | Free at the top level | Free at half the top level | Free at level 0 | Price past the free ones (doubles each paid use that day) |
| ------------------- | --------------------- | -------------------------- | --------------- | --------------------------------------------------------- |
| Play in voice       | 1 every 30 minutes    | 1 every 60 minutes         | none            | 1, 2, 4, 8, ... gold                                      |
| Add a recording     | 3 a day               | 2 a day                    | none            | 10, 20, 40, ... gold                                      |
| Delete a recording  | 2 a day               | 1 a day                    | none            | 5, 10, 20, ... gold                                       |
| Skip someone's song | 3 a day               | 2 a day                    | none            | 5, 10, 20, ... gold                                       |

Free plays are a rate (the wait is `30 minutes / scale` after the last free one); free adds, deletes, and skips are `round(3 * scale)`, `round(2 * scale)`, and `round(3 * scale)` a day. Removing someone else's song from the queue counts as a skip. Deleting your own recordings is always free. Gold is `floor(total XP / 500)` minus gold spent, so existing XP counts and new XP keeps earning. Days and prices reset at midnight `America/New_York`. Every use is recorded in SQLite (`web_usage`); failed actions are refunded. Policy constants live in `src/web/allowance.ts`.

Request path: browser → Caddy on the GCP relay (TLS for `usher.jaimexu.dev`, in `~/omnigent/deploy/docker/Caddyfile` on the VM) → frps vhost port 8080 → `usher-frpc` (`deploy/frpc.toml`) → `web:8080`. DNS is a Porkbun A record `usher.jaimexu.dev → 35.208.35.157`.

## Setup

### Discord Bot Permissions

Create an application in the Discord Developer Portal and turn on the **Server Members** and **Message Content** privileged intents (Bot > Privileged Gateway Intents). The bot uses `Guilds`, `GuildMembers`, `GuildMessages`, `MessageContent`, `GuildMessageReactions`, and `GuildVoiceStates`. Grant the bot:

- **View Channel** on all configured channels
- **Send Messages** & **Embed Links** in the status channel
- **Send Messages** in `#player-log` (and the admin log channel, if used)
- **Manage Channels** on the counter voice channel (deny **Connect** for `@everyone`)
- **Send Messages** in `#welcome`
- **Connect**, **Speak**, **Mute Members**, and **Deafen Members** in every voice channel it should follow people into (the last two let it undo a server mute or deafen)
- **Manage Roles** and **Manage Nicknames**, with the bot's role above the join role and every role it should restore

Turn off Discord's own join messages (Server Settings > Engagement > Send a random welcome message) so only the bot's welcome is posted.

### Configuration

Copy `.env.example` to `.env` and fill in your values:

```bash
cp .env.example .env
chmod 600 .env
```

| Variable                        | Required | Default               | Description                                                                                                               |
| ------------------------------- | -------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `DISCORD_TOKEN`                 | Yes      | —                     | Discord bot token                                                                                                         |
| `DISCORD_GUILD_ID`              | Yes      | —                     | Target Discord server (guild) ID                                                                                          |
| `COUNTER_CHANNEL_ID`            | Yes      | —                     | Voice channel ID renamed with the player count                                                                            |
| `STATUS_CHANNEL_ID`             | Yes      | —                     | Text channel ID for the live status embed                                                                                 |
| `MC_MANAGEMENT_URL`             | Yes      | —                     | WebSocket URL (`ws://` or `wss://`) of the Minecraft management server                                                    |
| `MC_MANAGEMENT_SECRET`          | Yes      | —                     | 40-character alphanumeric bearer secret for the management server                                                         |
| `MC_CONTAINER_URL`              | No       | —                     | Docker API URL of the Minecraft container, enables `/mc start`, `stop`, and `restart` (set by Compose)                    |
| `MC_RCON_PASSWORD`              | No       | —                     | Optional RCON password to enable low-TPS alerts and `/mc health`                                                          |
| `MC_RCON_HOST` / `MC_RCON_PORT` | No       | `minecraft` / `25575` | RCON host and port on the Docker network                                                                                  |
| `TPS_ALERT_THRESHOLD`           | No       | `15`                  | 1-minute TPS threshold (2 consecutive low checks) that triggers a `#admin-log` alert                                      |
| `TPS_CHECK_INTERVAL_SECONDS`    | No       | `30`                  | Seconds between TPS checks                                                                                                |
| `TPS_ALERT_COOLDOWN_SECONDS`    | No       | `900`                 | Cooldown in seconds between repeated low-TPS alerts                                                                       |
| `SPARK_ACTIVITY_PATH`           | No       | —                     | Path to Paper Spark's `activity.json` (`/spark/activity.json` in Docker)                                                  |
| `MC_LOG_PATH`                   | No       | —                     | Path to the server's `latest.log`, tailed for death messages (`/mclogs/latest.log` in Docker, mounted from `MC_LOGS_DIR`) |
| `JAVA_ADDRESS`                  | Yes      | —                     | Java Edition server address shown in status and `/join`                                                                   |
| `BEDROCK_ADDRESS`               | No       | —                     | Optional Bedrock Edition `host:port` address                                                                              |
| `SERVER_NAME`                   | No       | `Minecraft`           | Display name shown in embeds and `/join`                                                                                  |
| `ADMIN_LOG_CHANNEL_ID`          | No       | —                     | Optional text channel ID for server lifecycle, `/mc` audit logs, and backup alerts                                        |
| `ALERT_TOKEN`                   | No       | —                     | If set (≥16 chars), enables `POST /alert` on `ALERT_HTTP_HOST`:`ALERT_HTTP_PORT`                                          |
| `ALERT_HTTP_HOST` / `PORT`      | No       | `0.0.0.0` / `1790`    | Bind address for the host-local alert API (compose publishes `127.0.0.1:1790`)                                            |
| `JOIN_FEED_CHANNEL_ID`          | No       | —                     | Optional explicit text channel ID for player join/leave logs                                                              |
| `PLAYER_LOG_CHANNEL_NAME`       | No       | `player-log`          | Text channel name used for player join/leave logs when `JOIN_FEED_CHANNEL_ID` is unset                                    |
| `JOIN_ROLE_ID`                  | No       | —                     | Role ID given to every member who joins the Discord server                                                                |
| `WELCOME_CHANNEL_NAME`          | No       | `welcome`             | Text channel name for welcome messages                                                                                    |
| `DATA_DIR`                      | No       | `data`                | Directory where `usher.db` is stored (`/data` in Docker)                                                                  |
| `HOST_UID` / `HOST_GID`         | No       | `1000`                | UID/GID used by Docker Compose so `./data` stays owned by the host user                                                   |

### Host backup alerts

When `ALERT_TOKEN` and `ADMIN_LOG_CHANNEL_ID` are set, usher listens on
`http://127.0.0.1:1790` (published host-only by Compose) for:

```bash
curl -fsS http://127.0.0.1:1790/alert \
  -H "Authorization: Bearer $ALERT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"content":"**trapaholics backup:** test\nhello"}'
```

The bot posts `content` to the admin log channel. trapaholics backup scripts use
`USHER_ALERT_URL` + `USHER_ALERT_TOKEN` (same token value) instead of a Discord webhook.

### Running with Docker Compose

`docker-compose.yml` expects the external Docker network `trapaholics_mc` (where the Minecraft management endpoint is reachable):

```bash
docker compose up -d --build
```

Services: `usher` (the bot), `docker-proxy` (restricted Docker access for `/mc start`, `stop`, and `restart`; needs `DOCKER_GID` to match `stat -c %g /var/run/docker.sock`, defaults to 986), `web` (the site), `whisper` (transcription), and `frpc` (tunnel to the GCP relay). Before the first start, download the whisper models into `data/whisper/`:

```bash
mkdir -p data/whisper && cd data/whisper
curl -LO https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q8_0.bin
curl -LO https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin
```

`whisper` uses the GPU at PCI `0000:03:00.0` (the RX 6650 XT, not the integrated 680M) and needs `RENDER_GID` to match `stat -c %g /dev/dri/renderD128` (defaults to 992).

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
  alert-http.ts         Localhost HTTP API for host processes to post admin-log alerts
  store.ts              SQLite persistence (players, sessions, skins, emojis, members, kv)
  coalescer.ts          Rate-limit and error-backoff coalescer
  format.ts             Duration formatting
  log.ts                Scoped console logger
  discord/
    channels.ts         Text channel lookup by name and resilient send
    commands.ts         Slash command definitions and handlers
    counter.ts          Voice channel player counter
    faces.ts            Application emoji skin-face cache
    members.ts          Join role, role/nickname restore, and #welcome messages
    player-log.ts       #player-log join/leave/death feed, throttling, and channel resolver
    status.ts           Live status embed renderer and message manager
  leveling/
    backfill.ts         Resumable historical message/reaction backfill and curve analyzer CLI
    commands.ts         Leveling slash commands (/rank, /leaderboard, /title, /weekly-recap)
    config.ts           XP rules, quadratic level curve, and weekly schedule helpers
    engine.ts           Core XP cooldowns, reaction deduplication, voice ticks, and announcements
    render.ts           Dark PNG renderers for /rank cards and weekly top 5 graphics
    service.ts          Guild-scoped Discord event listeners, voice ticker, and weekly scheduler
    store.ts            SQLite persistence for XP, weekly buckets, titles, and backfill state
    titles-file.ts      Loader/validator for repo-tracked default milestone titles
    titles.json         Repo-tracked default milestone titles (every 10 levels)
    voice-anchor.ts     Voice presence in the busiest channel, leaves when empty, immediate rejoin on disconnect or move, undoes server mute/deafen
  voice/
    soundboard.ts       On-demand sound playback from sounds/
    output.ts           Routes the voice connection between the sound and music players
    music.ts            In-memory music queue with loop, shuffle, seek, volume, and history
    live-volume.ts      Applies the music volume as each Opus packet is encoded
    youtube.ts          yt-dlp link parsing, search, playlist lookup, and audio streaming
    ffmpeg.ts           Loudness-normalized Ogg Opus encoding for voice playback
    settings.ts         Recording on/off setting in the key-value store
    control-http.ts     Bot API the site uses for sounds, music, and the recording toggle
    recorder.ts         Per-member voice clips split on silence (when recording is on)
    ogg-opus.ts         Ogg Opus muxer for received Opus packets
    store.ts            SQLite index of clips, transcripts, and members
    transcriber.ts      Queue worker that sends clips to the whisper.cpp server
    naming.ts           Transcript cleanup and recorded-sound file names
  web/
    main.ts             Web UI entrypoint (docker compose service "web")
    server.ts           HTTP routes, owner/member gate, charging, and audio streaming with ranges
    auth.ts             Signed session cookie, OAuth state cookie, sign-in rate limit
    discord-oauth.ts    Discord OAuth code exchange and guild membership check
    allowance.ts        Member gold, free allowances by level, and doubling prices
    usage-ledger.ts     SQLite log of member plays, adds, deletes, and skips
    sounds.ts           sounds/ listing, uploads, copies, and deletes
    config.ts           Web environment variables
    public/             Static UI (HTML, CSS, JSDoc-typed JS checked by tsc)
deploy/
  frpc.toml             Tunnel from the web service to the GCP relay
  mc/
    rpc.ts              JSON-RPC 2.0 WebSocket client with reconnect/backoff
    server.ts           Minecraft server state sync and event emitter
    power.ts            Minecraft container start, stop, and restart through docker-proxy
    rcon.ts             Optional RCON client for lag checks and /mc health
    lag-monitor.ts      Low-TPS polling, Spark URL capture, and admin-log alerts
    death-log.ts        latest.log tailer and death message parser
  skins/
    textures.ts         Mojang and GeyserMC skin lookups
    face.ts             PNG face + hat renderer
test/                   Unit tests
```
