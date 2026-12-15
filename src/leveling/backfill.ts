import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  LEVELING_CONFIG,
  hasLinkOrMedia,
  levelProgress,
  type LevelCurve,
  type LevelingConfig,
} from "./config.ts";
import { LevelingStore, type BackfillUserTotals } from "./store.ts";
import { loadDefaultTitles } from "./titles-file.ts";

export interface ScannedMessage {
  readonly messageId: string;
  readonly channelId: string;
  readonly userId: string;
  readonly createdAt: number;
  readonly isMedia: boolean;
  readonly reactionCount: number;
}

export function replayBackfillMessages(
  messages: readonly ScannedMessage[],
  config: LevelingConfig = LEVELING_CONFIG,
): BackfillUserTotals[] {
  const ordered = [...messages].sort((a, b) =>
    a.createdAt !== b.createdAt
      ? a.createdAt - b.createdAt
      : a.messageId.localeCompare(b.messageId),
  );

  interface MutableTotals {
    userId: string;
    xp: number;
    textXp: number;
    mediaXp: number;
    reactionXp: number;
    messageCount: number;
    mediaCount: number;
    reactionCount: number;
    lastTextXpAt: number | undefined;
    lastMediaXpAt: number | undefined;
  }

  const byUser = new Map<string, MutableTotals>();

  for (const msg of ordered) {
    let totals = byUser.get(msg.userId);
    if (totals === undefined) {
      totals = {
        userId: msg.userId,
        xp: 0,
        textXp: 0,
        mediaXp: 0,
        reactionXp: 0,
        messageCount: 0,
        mediaCount: 0,
        reactionCount: 0,
        lastTextXpAt: undefined,
        lastMediaXpAt: undefined,
      };
      byUser.set(msg.userId, totals);
    }

    const mediaReady =
      totals.lastMediaXpAt === undefined ||
      msg.createdAt - totals.lastMediaXpAt >= config.mediaCooldownMs;
    const textReady =
      totals.lastTextXpAt === undefined ||
      msg.createdAt - totals.lastTextXpAt >= config.textCooldownMs;

    if (msg.isMedia && mediaReady) {
      totals.xp += config.mediaXp;
      totals.mediaXp += config.mediaXp;
      totals.mediaCount += 1;
      totals.lastMediaXpAt = msg.createdAt;
    } else if (textReady) {
      totals.xp += config.textXp;
      totals.textXp += config.textXp;
      totals.messageCount += 1;
      totals.lastTextXpAt = msg.createdAt;
    }

    if (msg.reactionCount > 0) {
      const reactionXp = msg.reactionCount * config.reactionXp;
      totals.xp += reactionXp;
      totals.reactionXp += reactionXp;
      totals.reactionCount += msg.reactionCount;
    }
  }

  return [...byUser.values()].sort((a, b) =>
    b.xp !== a.xp ? b.xp - a.xp : a.userId.localeCompare(b.userId),
  );
}

interface DiscordChannel {
  id: string;
  name?: string;
  type: number;
}

interface DiscordMessage {
  id: string;
  channel_id: string;
  timestamp: string;
  content: string;
  type: number;
  author: {
    id: string;
    username: string;
    bot?: boolean;
  };
  attachments: unknown[];
  reactions?: { count: number }[];
}

interface ThreadsResponse {
  threads: DiscordChannel[];
  has_more?: boolean;
}

const BACKFILL_MESSAGES_SCHEMA = `
CREATE TABLE IF NOT EXISTS leveling_backfill_messages (
  guild_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  username TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  is_media INTEGER NOT NULL,
  reaction_count INTEGER NOT NULL,
  PRIMARY KEY (guild_id, message_id)
);
CREATE INDEX IF NOT EXISTS leveling_backfill_messages_order
  ON leveling_backfill_messages (guild_id, created_at ASC, message_id ASC);
`;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function discordGet<T>(token: string, path: string): Promise<T | undefined> {
  for (;;) {
    const response = await fetch(`https://discord.com/api/v10${path}`, {
      headers: { Authorization: `Bot ${token}` },
    });
    if (response.status === 429) {
      const body = (await response.json()) as { retry_after?: number };
      const waitMs = Math.ceil(((body.retry_after ?? 1) + 0.25) * 1_000);
      await sleep(waitMs);
      continue;
    }
    if (response.status === 403 || response.status === 404) {
      return undefined;
    }
    if (!response.ok) {
      throw new Error(
        `Discord API ${path} failed with ${response.status}: ${await response.text()}`,
      );
    }
    const remaining = Number(response.headers.get("x-ratelimit-remaining") ?? "1");
    const resetAfter = Number(response.headers.get("x-ratelimit-reset-after") ?? "0");
    const data = (await response.json()) as T;
    if (remaining === 0 && resetAfter > 0) {
      await sleep(Math.ceil((resetAfter + 0.1) * 1_000));
    }
    return data;
  }
}

async function discoverChannels(token: string, guildId: string): Promise<DiscordChannel[]> {
  const rawChannels =
    (await discordGet<DiscordChannel[]>(token, `/guilds/${guildId}/channels`)) ?? [];
  const textLikeTypes = new Set([0, 2, 5, 13, 15, 16]);
  const channels = new Map<string, DiscordChannel>();
  for (const ch of rawChannels) {
    if (textLikeTypes.has(ch.type)) {
      channels.set(ch.id, ch);
    }
  }

  const activeThreads = await discordGet<ThreadsResponse>(
    token,
    `/guilds/${guildId}/threads/active`,
  );
  for (const thread of activeThreads?.threads ?? []) {
    channels.set(thread.id, thread);
  }

  for (const ch of rawChannels) {
    if (ch.type !== 0 && ch.type !== 5 && ch.type !== 15 && ch.type !== 16) continue;
    let before: string | undefined;
    for (;;) {
      const query = before === undefined ? "" : `?before=${encodeURIComponent(before)}`;
      const archived = await discordGet<ThreadsResponse>(
        token,
        `/channels/${ch.id}/threads/archived/public${query}`,
      );
      if (archived === undefined || archived.threads.length === 0) break;
      for (const thread of archived.threads) {
        channels.set(thread.id, thread);
      }
      if (archived.has_more !== true) break;
      before = archived.threads.at(-1)?.id;
      if (before === undefined) break;
    }
  }

  return [...channels.values()];
}

async function scanGuild(
  db: DatabaseSync,
  store: LevelingStore,
  token: string,
  guildId: string,
): Promise<void> {
  const channels = await discoverChannels(token, guildId);
  console.log(`Discovered ${channels.length} channels/threads in guild ${guildId}`);

  const insertMsg = db.prepare(
    `INSERT OR REPLACE INTO leveling_backfill_messages (
       guild_id, message_id, channel_id, user_id, username, created_at, is_media, reaction_count
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  for (const ch of channels) {
    const state = store.getBackfillState(guildId, ch.id);
    if (state?.completed === true) {
      console.log(`Skipping completed #${ch.name ?? ch.id} (${state.messagesScanned} msgs)`);
      continue;
    }

    let before = state?.oldestMessageId;
    let scanned = state?.messagesScanned ?? 0;
    process.stdout.write(`Scanning #${ch.name ?? ch.id} (${ch.id})... `);

    for (;;) {
      const query = before === undefined ? "?limit=100" : `?limit=100&before=${before}`;
      const batch = await discordGet<DiscordMessage[]>(
        token,
        `/channels/${ch.id}/messages${query}`,
      );
      if (batch === undefined) {
        console.log("inaccessible, skipping.");
        store.saveBackfillState(guildId, {
          channelId: ch.id,
          oldestMessageId: before,
          completed: true,
          messagesScanned: scanned,
        });
        break;
      }
      if (batch.length === 0) {
        store.saveBackfillState(guildId, {
          channelId: ch.id,
          oldestMessageId: before,
          completed: true,
          messagesScanned: scanned,
        });
        console.log(`done (${scanned} messages).`);
        break;
      }

      db.exec("BEGIN");
      try {
        for (const msg of batch) {
          if (msg.author.bot === true) continue;
          if (msg.type !== 0 && msg.type !== 19 && msg.type !== 21) continue;
          const createdAt = Date.parse(msg.timestamp);
          const isMedia = hasLinkOrMedia(msg.content, msg.attachments.length);
          const reactionCount = (msg.reactions ?? []).reduce((sum, r) => sum + r.count, 0);
          insertMsg.run(
            guildId,
            msg.id,
            msg.channel_id,
            msg.author.id,
            msg.author.username,
            createdAt,
            isMedia ? 1 : 0,
            reactionCount,
          );
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }

      scanned += batch.length;
      before = batch.at(-1)?.id;
      store.saveBackfillState(guildId, {
        channelId: ch.id,
        oldestMessageId: before,
        completed: batch.length < 100,
        messagesScanned: scanned,
      });

      if (batch.length < 100) {
        console.log(`done (${scanned} messages).`);
        break;
      }
    }
  }
}

function loadScanned(
  db: DatabaseSync,
  guildId: string,
): { messages: ScannedMessage[]; usernames: Map<string, string> } {
  const rows = db
    .prepare(
      `SELECT message_id, channel_id, user_id, username, created_at, is_media, reaction_count
       FROM leveling_backfill_messages
       WHERE guild_id = ?
       ORDER BY created_at ASC, message_id ASC`,
    )
    .all(guildId) as {
    message_id: string;
    channel_id: string;
    user_id: string;
    username: string;
    created_at: number;
    is_media: number;
    reaction_count: number;
  }[];

  const usernames = new Map<string, string>();
  const messages: ScannedMessage[] = rows.map((row) => {
    usernames.set(row.user_id, row.username);
    return {
      messageId: row.message_id,
      channelId: row.channel_id,
      userId: row.user_id,
      createdAt: row.created_at,
      isMedia: row.is_media === 1,
      reactionCount: row.reaction_count,
    };
  });
  return { messages, usernames };
}

function parseCurveArg(args: readonly string[]): LevelCurve {
  const idx = args.indexOf("--curve");
  if (idx === -1) return LEVELING_CONFIG.curve;
  const raw = args[idx + 1];
  if (raw === undefined) throw new Error("--curve requires a,b,c");
  const [a, b, c] = raw.split(",").map(Number);
  if (
    a === undefined ||
    b === undefined ||
    c === undefined ||
    !Number.isFinite(a) ||
    !Number.isFinite(b) ||
    !Number.isFinite(c)
  ) {
    throw new Error(`Invalid --curve "${raw}", expected a,b,c`);
  }
  return { a, b, c };
}

function percentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.floor((p / 100) * sortedAsc.length));
  return sortedAsc[idx] ?? 0;
}

function printAnalysis(
  totals: readonly BackfillUserTotals[],
  usernames: ReadonlyMap<string, string>,
  curve: LevelCurve,
): void {
  const xpSorted = totals.map((t) => t.xp).sort((a, b) => a - b);
  const totalMessages = totals.reduce((s, t) => s + t.messageCount + t.mediaCount, 0);
  const totalReactions = totals.reduce((s, t) => s + t.reactionCount, 0);

  console.log(`\nCurve: ${curve.a}*L^2 + ${curve.b}*L + ${curve.c}`);
  console.log(
    `Users: ${totals.length} | Credited messages: ${totalMessages.toLocaleString("en-US")} | Reactions: ${totalReactions.toLocaleString("en-US")}`,
  );
  console.log(
    `XP percentiles: p50=${percentile(xpSorted, 50).toLocaleString("en-US")} | p75=${percentile(xpSorted, 75).toLocaleString("en-US")} | p90=${percentile(xpSorted, 90).toLocaleString("en-US")} | p95=${percentile(xpSorted, 95).toLocaleString("en-US")} | max=${percentile(xpSorted, 100).toLocaleString("en-US")}`,
  );
  console.log("\nTop 25 users:");
  for (const [index, user] of totals.slice(0, 25).entries()) {
    const progress = levelProgress(user.xp, curve);
    const name = usernames.get(user.userId) ?? user.userId;
    console.log(
      `  #${String(index + 1).padStart(2)} ${name.padEnd(22)} Lvl ${String(progress.level).padStart(3)} | ${user.xp.toLocaleString("en-US").padStart(9)} XP (text=${user.textXp.toLocaleString("en-US")}, media=${user.mediaXp.toLocaleString("en-US")}, react=${user.reactionXp.toLocaleString("en-US")})`,
    );
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const doScan = args.includes("--scan");
  const doAnalyze = args.includes("--analyze") || args.includes("--apply");
  const doApply = args.includes("--apply");
  if (!doScan && !doAnalyze) {
    console.log(
      "Usage: node --env-file-if-exists=.env src/leveling/backfill.ts [--scan] [--analyze] [--apply] [--curve a,b,c]",
    );
    return;
  }

  const rawDataDir = process.env.DATA_DIR?.trim();
  const dataDir = rawDataDir !== undefined && rawDataDir !== "" ? rawDataDir : "data";
  const dbPath = join(dataDir, "usher.db");
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(BACKFILL_MESSAGES_SCHEMA);
  const store = new LevelingStore(db);

  try {
    if (doScan) {
      const token = process.env.DISCORD_TOKEN?.trim();
      if (token === undefined || token === "") {
        throw new Error("DISCORD_TOKEN is required for --scan");
      }
      await scanGuild(db, store, token, LEVELING_CONFIG.guildId);
    }

    if (doAnalyze) {
      const curve = parseCurveArg(args);
      const { messages, usernames } = loadScanned(db, LEVELING_CONFIG.guildId);
      const totals = replayBackfillMessages(messages, LEVELING_CONFIG);
      printAnalysis(totals, usernames, curve);

      if (doApply) {
        store.applyBackfillTotals(LEVELING_CONFIG.guildId, totals, curve);
        store.seedTitles(LEVELING_CONFIG.guildId, loadDefaultTitles());
        console.log(`\nApplied starting XP and levels for ${totals.length} users to ${dbPath}.`);
      }
    }
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  await main();
}
