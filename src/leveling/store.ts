import type { DatabaseSync } from "node:sqlite";
import { LEVELING_CONFIG, dayKeyForTimestamp, levelProgress, type LevelCurve } from "./config.ts";

export type XpSource = "text" | "media" | "reaction" | "voice";

export interface UserXpRecord {
  readonly userId: string;
  readonly xp: number;
  readonly level: number;
  readonly textXp: number;
  readonly mediaXp: number;
  readonly reactionXp: number;
  readonly voiceXp: number;
  readonly messageCount: number;
  readonly mediaCount: number;
  readonly reactionCount: number;
  readonly voiceMinutes: number;
  readonly lastTextXpAt: number | undefined;
  readonly lastMediaXpAt: number | undefined;
}

export interface PeriodXpRecord {
  readonly userId: string;
  readonly xp: number;
  readonly textXp: number;
  readonly mediaXp: number;
  readonly reactionXp: number;
  readonly voiceXp: number;
}

export interface WeeklyXpRecord extends PeriodXpRecord {
  readonly weekKey: string;
}

export interface MilestoneTitle {
  readonly level: number;
  readonly title: string;
}

export interface AwardXpInput {
  readonly guildId: string;
  readonly userId: string;
  readonly source: XpSource;
  readonly amount: number;
  readonly weekKey: string;
  readonly dayKey?: string;
  readonly timestampMs: number;
  readonly countDelta?: number;
  readonly isDuoVoice?: boolean;
  readonly curve?: LevelCurve;
}

export interface AwardXpResult {
  readonly previousLevel: number;
  readonly newLevel: number;
  readonly totalXp: number;
  readonly leveledUp: boolean;
  readonly unlockedMilestone: MilestoneTitle | undefined;
}

export interface BackfillUserTotals {
  readonly userId: string;
  readonly xp: number;
  readonly textXp: number;
  readonly mediaXp: number;
  readonly reactionXp: number;
  readonly messageCount: number;
  readonly mediaCount: number;
  readonly reactionCount: number;
  readonly lastTextXpAt: number | undefined;
  readonly lastMediaXpAt: number | undefined;
}

export interface BackfillChannelState {
  readonly channelId: string;
  readonly oldestMessageId: string | undefined;
  readonly completed: boolean;
  readonly messagesScanned: number;
}

const LEVELING_SCHEMA = `
CREATE TABLE IF NOT EXISTS leveling_users (
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  xp INTEGER NOT NULL DEFAULT 0,
  level INTEGER NOT NULL DEFAULT 0,
  text_xp INTEGER NOT NULL DEFAULT 0,
  media_xp INTEGER NOT NULL DEFAULT 0,
  reaction_xp INTEGER NOT NULL DEFAULT 0,
  voice_xp INTEGER NOT NULL DEFAULT 0,
  message_count INTEGER NOT NULL DEFAULT 0,
  media_count INTEGER NOT NULL DEFAULT 0,
  reaction_count INTEGER NOT NULL DEFAULT 0,
  voice_minutes INTEGER NOT NULL DEFAULT 0,
  last_text_xp_at INTEGER,
  last_media_xp_at INTEGER,
  PRIMARY KEY (guild_id, user_id)
);
CREATE INDEX IF NOT EXISTS leveling_users_rank
  ON leveling_users (guild_id, xp DESC, user_id ASC);
CREATE TABLE IF NOT EXISTS leveling_weekly (
  guild_id TEXT NOT NULL,
  week_key TEXT NOT NULL,
  user_id TEXT NOT NULL,
  xp INTEGER NOT NULL DEFAULT 0,
  text_xp INTEGER NOT NULL DEFAULT 0,
  media_xp INTEGER NOT NULL DEFAULT 0,
  reaction_xp INTEGER NOT NULL DEFAULT 0,
  voice_xp INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, week_key, user_id)
);
CREATE INDEX IF NOT EXISTS leveling_weekly_rank
  ON leveling_weekly (guild_id, week_key, xp DESC, user_id ASC);
CREATE TABLE IF NOT EXISTS leveling_daily (
  guild_id TEXT NOT NULL,
  day_key TEXT NOT NULL,
  user_id TEXT NOT NULL,
  xp INTEGER NOT NULL DEFAULT 0,
  text_xp INTEGER NOT NULL DEFAULT 0,
  media_xp INTEGER NOT NULL DEFAULT 0,
  reaction_xp INTEGER NOT NULL DEFAULT 0,
  voice_xp INTEGER NOT NULL DEFAULT 0,
  duo_voice_minutes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, day_key, user_id)
);
CREATE INDEX IF NOT EXISTS leveling_daily_rank
  ON leveling_daily (guild_id, day_key, xp DESC, user_id ASC);
CREATE TABLE IF NOT EXISTS leveling_daily_posts (
  guild_id TEXT NOT NULL,
  day_key TEXT NOT NULL,
  posted_at INTEGER NOT NULL,
  PRIMARY KEY (guild_id, day_key)
);
CREATE TABLE IF NOT EXISTS leveling_titles (
  guild_id TEXT NOT NULL,
  level INTEGER NOT NULL,
  title TEXT NOT NULL,
  PRIMARY KEY (guild_id, level)
);
CREATE TABLE IF NOT EXISTS leveling_reaction_credits (
  guild_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  reactor_id TEXT NOT NULL,
  emoji_key TEXT NOT NULL,
  credited_at INTEGER NOT NULL,
  PRIMARY KEY (guild_id, message_id, reactor_id, emoji_key)
);
CREATE TABLE IF NOT EXISTS leveling_weekly_posts (
  guild_id TEXT NOT NULL,
  week_key TEXT NOT NULL,
  posted_at INTEGER NOT NULL,
  PRIMARY KEY (guild_id, week_key)
);
CREATE TABLE IF NOT EXISTS leveling_backfill_state (
  guild_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  oldest_message_id TEXT,
  completed INTEGER NOT NULL DEFAULT 0,
  messages_scanned INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, channel_id)
);
`;

interface UserRow {
  user_id: string;
  xp: number;
  level: number;
  text_xp: number;
  media_xp: number;
  reaction_xp: number;
  voice_xp: number;
  message_count: number;
  media_count: number;
  reaction_count: number;
  voice_minutes: number;
  last_text_xp_at: number | null;
  last_media_xp_at: number | null;
}

interface WeeklyRow {
  user_id: string;
  week_key: string;
  xp: number;
  text_xp: number;
  media_xp: number;
  reaction_xp: number;
  voice_xp: number;
}

function toUserRecord(row: UserRow): UserXpRecord {
  return {
    userId: row.user_id,
    xp: row.xp,
    level: row.level,
    textXp: row.text_xp,
    mediaXp: row.media_xp,
    reactionXp: row.reaction_xp,
    voiceXp: row.voice_xp,
    messageCount: row.message_count,
    mediaCount: row.media_count,
    reactionCount: row.reaction_count,
    voiceMinutes: row.voice_minutes,
    lastTextXpAt: row.last_text_xp_at ?? undefined,
    lastMediaXpAt: row.last_media_xp_at ?? undefined,
  };
}

interface PeriodRow {
  user_id: string;
  xp: number;
  text_xp: number;
  media_xp: number;
  reaction_xp: number;
  voice_xp: number;
}

function toPeriodRecord(row: PeriodRow): PeriodXpRecord {
  return {
    userId: row.user_id,
    xp: row.xp,
    textXp: row.text_xp,
    mediaXp: row.media_xp,
    reactionXp: row.reaction_xp,
    voiceXp: row.voice_xp,
  };
}

function toWeeklyRecord(row: WeeklyRow): WeeklyXpRecord {
  return {
    userId: row.user_id,
    weekKey: row.week_key,
    xp: row.xp,
    textXp: row.text_xp,
    mediaXp: row.media_xp,
    reactionXp: row.reaction_xp,
    voiceXp: row.voice_xp,
  };
}

export class LevelingStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    this.#db.exec(LEVELING_SCHEMA);
    const cols = this.#db.prepare("PRAGMA table_info(leveling_daily)").all() as { name: string }[];
    if (!cols.some((col) => col.name === "duo_voice_minutes")) {
      this.#db.exec(
        "ALTER TABLE leveling_daily ADD COLUMN duo_voice_minutes INTEGER NOT NULL DEFAULT 0",
      );
    }
  }

  #transaction<T>(run: () => T): T {
    this.#db.exec("BEGIN");
    try {
      const result = run();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  seedTitles(guildId: string, titles: readonly MilestoneTitle[]): void {
    const stmt = this.#db.prepare(
      `INSERT OR IGNORE INTO leveling_titles (guild_id, level, title) VALUES (?, ?, ?)`,
    );
    this.#transaction(() => {
      for (const entry of titles) {
        stmt.run(guildId, entry.level, entry.title);
      }
    });
  }

  listTitles(guildId: string): MilestoneTitle[] {
    const rows = this.#db
      .prepare("SELECT level, title FROM leveling_titles WHERE guild_id = ? ORDER BY level ASC")
      .all(guildId) as { level: number; title: string }[];
    return rows.map((row) => ({ level: row.level, title: row.title }));
  }

  setTitle(guildId: string, level: number, title: string): void {
    this.#db
      .prepare(
        `INSERT INTO leveling_titles (guild_id, level, title) VALUES (?, ?, ?)
         ON CONFLICT (guild_id, level) DO UPDATE SET title = excluded.title`,
      )
      .run(guildId, level, title);
  }

  removeTitle(guildId: string, level: number): boolean {
    const result = this.#db
      .prepare("DELETE FROM leveling_titles WHERE guild_id = ? AND level = ?")
      .run(guildId, level);
    return Number(result.changes) > 0;
  }

  getTitleForLevel(guildId: string, level: number): MilestoneTitle | undefined {
    const row = this.#db
      .prepare(
        `SELECT level, title FROM leveling_titles
         WHERE guild_id = ? AND level <= ?
         ORDER BY level DESC LIMIT 1`,
      )
      .get(guildId, level) as { level: number; title: string } | undefined;
    return row === undefined ? undefined : { level: row.level, title: row.title };
  }

  getHighestMilestoneBetween(
    guildId: string,
    previousLevel: number,
    newLevel: number,
  ): MilestoneTitle | undefined {
    if (newLevel <= previousLevel) return undefined;
    const row = this.#db
      .prepare(
        `SELECT level, title FROM leveling_titles
         WHERE guild_id = ? AND level > ? AND level <= ?
         ORDER BY level DESC LIMIT 1`,
      )
      .get(guildId, previousLevel, newLevel) as { level: number; title: string } | undefined;
    return row === undefined ? undefined : { level: row.level, title: row.title };
  }

  getUser(guildId: string, userId: string): UserXpRecord | undefined {
    const row = this.#db
      .prepare("SELECT * FROM leveling_users WHERE guild_id = ? AND user_id = ?")
      .get(guildId, userId) as UserRow | undefined;
    return row === undefined ? undefined : toUserRecord(row);
  }

  getUserRank(guildId: string, userId: string): number | undefined {
    const user = this.getUser(guildId, userId);
    if (user === undefined) return undefined;
    const row = this.#db
      .prepare(
        `SELECT COUNT(*) AS ahead FROM leveling_users
         WHERE guild_id = ? AND (xp > ? OR (xp = ? AND user_id < ?))`,
      )
      .get(guildId, user.xp, user.xp, userId) as { ahead: number };
    return row.ahead + 1;
  }

  getTopLevel(guildId: string, excludeUserId: string): number {
    const row = this.#db
      .prepare(
        "SELECT COALESCE(MAX(level), 0) AS level FROM leveling_users WHERE guild_id = ? AND user_id != ?",
      )
      .get(guildId, excludeUserId) as { level: number };
    return row.level;
  }

  getTotalUsers(guildId: string): number {
    const row = this.#db
      .prepare("SELECT COUNT(*) AS total FROM leveling_users WHERE guild_id = ? AND xp > 0")
      .get(guildId) as { total: number };
    return row.total;
  }

  getTopAllTime(guildId: string, limit: number): UserXpRecord[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM leveling_users
         WHERE guild_id = ? AND xp > 0
         ORDER BY xp DESC, user_id ASC LIMIT ?`,
      )
      .all(guildId, limit) as unknown as UserRow[];
    return rows.map(toUserRecord);
  }

  getUserWeekly(guildId: string, weekKey: string, userId: string): WeeklyXpRecord | undefined {
    const row = this.#db
      .prepare("SELECT * FROM leveling_weekly WHERE guild_id = ? AND week_key = ? AND user_id = ?")
      .get(guildId, weekKey, userId) as WeeklyRow | undefined;
    return row === undefined ? undefined : toWeeklyRecord(row);
  }

  getTopWeekly(guildId: string, weekKey: string, limit: number): WeeklyXpRecord[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM leveling_weekly
         WHERE guild_id = ? AND week_key = ? AND xp > 0
         ORDER BY xp DESC, user_id ASC LIMIT ?`,
      )
      .all(guildId, weekKey, limit) as unknown as WeeklyRow[];
    return rows.map(toWeeklyRecord);
  }

  getTopDaily(guildId: string, dayKey: string, limit: number): PeriodXpRecord[] {
    const rows = this.#db
      .prepare(
        `SELECT user_id, xp, text_xp, media_xp, reaction_xp, voice_xp
         FROM leveling_daily
         WHERE guild_id = ? AND day_key = ? AND xp > 0
         ORDER BY xp DESC, user_id ASC LIMIT ?`,
      )
      .all(guildId, dayKey, limit) as unknown as PeriodRow[];
    return rows.map(toPeriodRecord);
  }

  getDuoVoiceMinutes(guildId: string, dayKey: string, userId: string): number {
    const row = this.#db
      .prepare(
        "SELECT duo_voice_minutes FROM leveling_daily WHERE guild_id = ? AND day_key = ? AND user_id = ?",
      )
      .get(guildId, dayKey, userId) as { duo_voice_minutes: number } | undefined;
    return row?.duo_voice_minutes ?? 0;
  }

  getTopMonthly(guildId: string, monthKey: string, limit: number): PeriodXpRecord[] {
    const rows = this.#db
      .prepare(
        `SELECT user_id,
           SUM(xp) AS xp,
           SUM(text_xp) AS text_xp,
           SUM(media_xp) AS media_xp,
           SUM(reaction_xp) AS reaction_xp,
           SUM(voice_xp) AS voice_xp
         FROM leveling_daily
         WHERE guild_id = ? AND day_key LIKE ?
         GROUP BY user_id
         HAVING SUM(xp) > 0
         ORDER BY xp DESC, user_id ASC LIMIT ?`,
      )
      .all(guildId, `${monthKey}-%`, limit) as unknown as PeriodRow[];
    return rows.map(toPeriodRecord);
  }

  recordReactionCredit(
    guildId: string,
    messageId: string,
    reactorId: string,
    emojiKey: string,
    now: number,
  ): boolean {
    const result = this.#db
      .prepare(
        `INSERT OR IGNORE INTO leveling_reaction_credits
         (guild_id, message_id, reactor_id, emoji_key, credited_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(guildId, messageId, reactorId, emojiKey, now);
    return Number(result.changes) > 0;
  }

  awardXp(input: AwardXpInput): AwardXpResult {
    const curve = input.curve ?? LEVELING_CONFIG.curve;
    const countDelta = input.countDelta ?? 1;
    const textXp = input.source === "text" ? input.amount : 0;
    const mediaXp = input.source === "media" ? input.amount : 0;
    const reactionXp = input.source === "reaction" ? input.amount : 0;
    const voiceXp = input.source === "voice" ? input.amount : 0;
    const messageCount = input.source === "text" ? countDelta : 0;
    const mediaCount = input.source === "media" ? countDelta : 0;
    const reactionCount = input.source === "reaction" ? countDelta : 0;
    const voiceMinutes = input.source === "voice" ? countDelta : 0;
    const lastTextXpAt = input.source === "text" ? input.timestampMs : null;
    const lastMediaXpAt = input.source === "media" ? input.timestampMs : null;

    return this.#transaction(() => {
      const existing = this.getUser(input.guildId, input.userId);
      const previousLevel = existing?.level ?? 0;
      const totalXp = (existing?.xp ?? 0) + input.amount;
      const newLevel = levelProgress(totalXp, curve).level;

      this.#db
        .prepare(
          `INSERT INTO leveling_users (
             guild_id, user_id, xp, level,
             text_xp, media_xp, reaction_xp, voice_xp,
             message_count, media_count, reaction_count, voice_minutes,
             last_text_xp_at, last_media_xp_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (guild_id, user_id) DO UPDATE SET
             xp = leveling_users.xp + excluded.xp,
             level = excluded.level,
             text_xp = leveling_users.text_xp + excluded.text_xp,
             media_xp = leveling_users.media_xp + excluded.media_xp,
             reaction_xp = leveling_users.reaction_xp + excluded.reaction_xp,
             voice_xp = leveling_users.voice_xp + excluded.voice_xp,
             message_count = leveling_users.message_count + excluded.message_count,
             media_count = leveling_users.media_count + excluded.media_count,
             reaction_count = leveling_users.reaction_count + excluded.reaction_count,
             voice_minutes = leveling_users.voice_minutes + excluded.voice_minutes,
             last_text_xp_at = COALESCE(excluded.last_text_xp_at, leveling_users.last_text_xp_at),
             last_media_xp_at = COALESCE(excluded.last_media_xp_at, leveling_users.last_media_xp_at)`,
        )
        .run(
          input.guildId,
          input.userId,
          input.amount,
          newLevel,
          textXp,
          mediaXp,
          reactionXp,
          voiceXp,
          messageCount,
          mediaCount,
          reactionCount,
          voiceMinutes,
          lastTextXpAt,
          lastMediaXpAt,
        );

      this.#db
        .prepare(
          `INSERT INTO leveling_weekly (
             guild_id, week_key, user_id, xp, text_xp, media_xp, reaction_xp, voice_xp
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (guild_id, week_key, user_id) DO UPDATE SET
             xp = leveling_weekly.xp + excluded.xp,
             text_xp = leveling_weekly.text_xp + excluded.text_xp,
             media_xp = leveling_weekly.media_xp + excluded.media_xp,
             reaction_xp = leveling_weekly.reaction_xp + excluded.reaction_xp,
             voice_xp = leveling_weekly.voice_xp + excluded.voice_xp`,
        )
        .run(
          input.guildId,
          input.weekKey,
          input.userId,
          input.amount,
          textXp,
          mediaXp,
          reactionXp,
          voiceXp,
        );

      const dayKey = input.dayKey ?? dayKeyForTimestamp(input.timestampMs);
      const duoVoiceDelta = input.isDuoVoice === true ? countDelta : 0;
      this.#db
        .prepare(
          `INSERT INTO leveling_daily (
             guild_id, day_key, user_id, xp, text_xp, media_xp, reaction_xp, voice_xp, duo_voice_minutes
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (guild_id, day_key, user_id) DO UPDATE SET
             xp = leveling_daily.xp + excluded.xp,
             text_xp = leveling_daily.text_xp + excluded.text_xp,
             media_xp = leveling_daily.media_xp + excluded.media_xp,
             reaction_xp = leveling_daily.reaction_xp + excluded.reaction_xp,
             voice_xp = leveling_daily.voice_xp + excluded.voice_xp,
             duo_voice_minutes = leveling_daily.duo_voice_minutes + excluded.duo_voice_minutes`,
        )
        .run(
          input.guildId,
          dayKey,
          input.userId,
          input.amount,
          textXp,
          mediaXp,
          reactionXp,
          voiceXp,
          duoVoiceDelta,
        );

      const unlockedMilestone = this.getHighestMilestoneBetween(
        input.guildId,
        previousLevel,
        newLevel,
      );

      return {
        previousLevel,
        newLevel,
        totalXp,
        leveledUp: newLevel > previousLevel,
        unlockedMilestone,
      };
    });
  }

  applyBackfillTotals(
    guildId: string,
    totals: readonly BackfillUserTotals[],
    curve: LevelCurve = LEVELING_CONFIG.curve,
  ): void {
    const stmt = this.#db.prepare(
      `INSERT INTO leveling_users (
         guild_id, user_id, xp, level,
         text_xp, media_xp, reaction_xp, voice_xp,
         message_count, media_count, reaction_count, voice_minutes,
         last_text_xp_at, last_media_xp_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0, ?, ?)
       ON CONFLICT (guild_id, user_id) DO UPDATE SET
         xp = excluded.xp + leveling_users.voice_xp,
         level = excluded.level,
         text_xp = excluded.text_xp,
         media_xp = excluded.media_xp,
         reaction_xp = excluded.reaction_xp,
         message_count = excluded.message_count,
         media_count = excluded.media_count,
         reaction_count = excluded.reaction_count,
         last_text_xp_at = COALESCE(leveling_users.last_text_xp_at, excluded.last_text_xp_at),
         last_media_xp_at = COALESCE(leveling_users.last_media_xp_at, excluded.last_media_xp_at)`,
    );
    this.#transaction(() => {
      for (const user of totals) {
        const existing = this.getUser(guildId, user.userId);
        const totalXp = user.xp + (existing?.voiceXp ?? 0);
        const level = levelProgress(totalXp, curve).level;
        stmt.run(
          guildId,
          user.userId,
          user.xp,
          level,
          user.textXp,
          user.mediaXp,
          user.reactionXp,
          user.messageCount,
          user.mediaCount,
          user.reactionCount,
          user.lastTextXpAt ?? null,
          user.lastMediaXpAt ?? null,
        );
      }
    });
  }

  recalculateAllLevels(guildId: string, curve: LevelCurve = LEVELING_CONFIG.curve): number {
    const rows = this.#db
      .prepare("SELECT user_id, xp FROM leveling_users WHERE guild_id = ?")
      .all(guildId) as { user_id: string; xp: number }[];
    const update = this.#db.prepare(
      "UPDATE leveling_users SET level = ? WHERE guild_id = ? AND user_id = ?",
    );
    this.#transaction(() => {
      for (const row of rows) {
        update.run(levelProgress(row.xp, curve).level, guildId, row.user_id);
      }
    });
    return rows.length;
  }

  hasPostedWeekly(guildId: string, weekKey: string): boolean {
    return (
      this.#db
        .prepare("SELECT 1 FROM leveling_weekly_posts WHERE guild_id = ? AND week_key = ?")
        .get(guildId, weekKey) !== undefined
    );
  }

  markWeeklyPosted(guildId: string, weekKey: string, now: number): void {
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO leveling_weekly_posts (guild_id, week_key, posted_at)
         VALUES (?, ?, ?)`,
      )
      .run(guildId, weekKey, now);
  }

  hasPostedDaily(guildId: string, dayKey: string): boolean {
    return (
      this.#db
        .prepare("SELECT 1 FROM leveling_daily_posts WHERE guild_id = ? AND day_key = ?")
        .get(guildId, dayKey) !== undefined
    );
  }

  markDailyPosted(guildId: string, dayKey: string, now: number): void {
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO leveling_daily_posts (guild_id, day_key, posted_at)
         VALUES (?, ?, ?)`,
      )
      .run(guildId, dayKey, now);
  }

  getBackfillState(guildId: string, channelId: string): BackfillChannelState | undefined {
    const row = this.#db
      .prepare(
        `SELECT channel_id, oldest_message_id, completed, messages_scanned
         FROM leveling_backfill_state WHERE guild_id = ? AND channel_id = ?`,
      )
      .get(guildId, channelId) as
      | {
          channel_id: string;
          oldest_message_id: string | null;
          completed: number;
          messages_scanned: number;
        }
      | undefined;
    if (row === undefined) return undefined;
    return {
      channelId: row.channel_id,
      oldestMessageId: row.oldest_message_id ?? undefined,
      completed: row.completed === 1,
      messagesScanned: row.messages_scanned,
    };
  }

  saveBackfillState(guildId: string, state: BackfillChannelState): void {
    this.#db
      .prepare(
        `INSERT INTO leveling_backfill_state (
           guild_id, channel_id, oldest_message_id, completed, messages_scanned
         ) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (guild_id, channel_id) DO UPDATE SET
           oldest_message_id = excluded.oldest_message_id,
           completed = excluded.completed,
           messages_scanned = excluded.messages_scanned`,
      )
      .run(
        guildId,
        state.channelId,
        state.oldestMessageId ?? null,
        state.completed ? 1 : 0,
        state.messagesScanned,
      );
  }
}
