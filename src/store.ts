import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { MemberLedger, SavedMember } from "./discord/members.ts";
import type { AnnouncementLedger, Announcements } from "./discord/player-log.ts";
import { LevelingStore } from "./leveling/store.ts";
import type { Player } from "./mc/server.ts";
import { VoiceClipStore } from "./voice/store.ts";
import { UsageLedger } from "./web/usage-ledger.ts";

export interface PlayerStats {
  id: string;
  name: string;
  firstSeen: number;
  lastSeen: number;
  playtimeMs: number;
  sessionStart: number | undefined;
  skinHash: string | undefined;
}

export interface SkinRecord {
  hash: string | undefined;
  checkedAt: number;
}

export interface EmojiRecord {
  id: string;
  name: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS players (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  playtime_ms INTEGER NOT NULL DEFAULT 0,
  session_start INTEGER,
  skin_hash TEXT,
  skin_checked_at INTEGER
);
CREATE INDEX IF NOT EXISTS players_name ON players (name COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS emojis (
  skin_hash TEXT PRIMARY KEY,
  emoji_id TEXT NOT NULL,
  emoji_name TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS announcements (
  player_id TEXT PRIMARY KEY,
  joined_at INTEGER,
  died_at INTEGER,
  leave_pending INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS members (
  user_id TEXT PRIMARY KEY,
  role_ids TEXT NOT NULL,
  nickname TEXT,
  joined_at INTEGER
);
CREATE TABLE IF NOT EXISTS guild_members (
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role_ids TEXT NOT NULL,
  nickname TEXT,
  joined_at INTEGER,
  PRIMARY KEY (guild_id, user_id)
);
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

interface PlayerRow {
  id: string;
  name: string;
  first_seen: number;
  last_seen: number;
  playtime_ms: number;
  session_start: number | null;
  skin_hash: string | null;
}

function toStats(row: PlayerRow): PlayerStats {
  return {
    id: row.id,
    name: row.name,
    firstSeen: row.first_seen,
    lastSeen: row.last_seen,
    playtimeMs: row.playtime_ms,
    sessionStart: row.session_start ?? undefined,
    skinHash: row.skin_hash ?? undefined,
  };
}

export class Store implements AnnouncementLedger, MemberLedger {
  readonly #db: DatabaseSync;
  #leveling: LevelingStore | undefined;
  #voice: VoiceClipStore | undefined;
  #usage: UsageLedger | undefined;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA journal_mode = WAL");
    this.#db.exec("PRAGMA busy_timeout = 5000");
    this.#db.exec(SCHEMA);
  }

  close(): void {
    this.#db.close();
  }

  leveling(): LevelingStore {
    this.#leveling ??= new LevelingStore(this.#db);
    return this.#leveling;
  }

  voice(): VoiceClipStore {
    this.#voice ??= new VoiceClipStore(this.#db);
    return this.#voice;
  }

  usage(): UsageLedger {
    this.#usage ??= new UsageLedger(this.#db);
    return this.#usage;
  }

  #transaction(run: () => void): void {
    this.#db.exec("BEGIN");
    try {
      run();
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #openSession(player: Player, now: number): void {
    this.#db
      .prepare(
        `INSERT INTO players (id, name, first_seen, last_seen, session_start)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           name = excluded.name,
           last_seen = excluded.last_seen,
           session_start = COALESCE(players.session_start, excluded.session_start)`,
      )
      .run(player.id, player.name, now, now, now);
  }

  #closeSession(id: string, end: number): void {
    this.#db
      .prepare(
        `UPDATE players SET
           playtime_ms = playtime_ms + MAX(0, ? - session_start),
           last_seen = MAX(last_seen, ?),
           session_start = NULL
         WHERE id = ? AND session_start IS NOT NULL`,
      )
      .run(end, end, id);
  }

  recordJoin(player: Player, now: number): void {
    this.#openSession(player, now);
  }

  recordLeave(player: Player, now: number): void {
    this.#closeSession(player.id, now);
  }

  reconcile(online: readonly Player[], now: number): void {
    const onlineIds = new Set(online.map((player) => player.id));
    this.#transaction(() => {
      const open = this.#db
        .prepare("SELECT id, last_seen FROM players WHERE session_start IS NOT NULL")
        .all() as { id: string; last_seen: number }[];
      for (const row of open) {
        if (!onlineIds.has(row.id)) this.#closeSession(row.id, row.last_seen);
      }
      for (const player of online) this.#openSession(player, now);
    });
  }

  closeAllSessions(now: number): void {
    this.#transaction(() => {
      const open = this.#db
        .prepare("SELECT id FROM players WHERE session_start IS NOT NULL")
        .all() as { id: string }[];
      for (const row of open) this.#closeSession(row.id, now);
    });
  }

  touch(online: readonly Player[], now: number): void {
    const statement = this.#db.prepare(
      "UPDATE players SET last_seen = ? WHERE id = ? AND session_start IS NOT NULL",
    );
    this.#transaction(() => {
      for (const player of online) statement.run(now, player.id);
    });
  }

  getPlayer(id: string): PlayerStats | undefined {
    const row = this.#db.prepare("SELECT * FROM players WHERE id = ?").get(id) as
      PlayerRow | undefined;
    return row === undefined ? undefined : toStats(row);
  }

  findPlayer(name: string): PlayerStats | undefined {
    const row = this.#db
      .prepare(
        "SELECT * FROM players WHERE name = ? COLLATE NOCASE ORDER BY last_seen DESC LIMIT 1",
      )
      .get(name) as PlayerRow | undefined;
    return row === undefined ? undefined : toStats(row);
  }

  searchNames(prefix: string, limit: number): string[] {
    const escaped = prefix.replace(/[\\%_]/g, (char) => `\\${char}`);
    const rows = this.#db
      .prepare(
        `SELECT name FROM players WHERE name LIKE ? ESCAPE '\\'
         ORDER BY last_seen DESC LIMIT ?`,
      )
      .all(`${escaped}%`, limit) as { name: string }[];
    return rows.map((row) => row.name);
  }

  getSkin(id: string): SkinRecord | undefined {
    const row = this.#db
      .prepare("SELECT skin_hash, skin_checked_at FROM players WHERE id = ?")
      .get(id) as { skin_hash: string | null; skin_checked_at: number | null } | undefined;
    if (row?.skin_checked_at === null || row === undefined) return undefined;
    return { hash: row.skin_hash ?? undefined, checkedAt: row.skin_checked_at };
  }

  setSkin(id: string, hash: string | undefined, now: number): void {
    this.#db
      .prepare("UPDATE players SET skin_hash = ?, skin_checked_at = ? WHERE id = ?")
      .run(hash ?? null, now, id);
  }

  skinInUse(hash: string): boolean {
    return (
      this.#db.prepare("SELECT 1 FROM players WHERE skin_hash = ? LIMIT 1").get(hash) !== undefined
    );
  }

  getEmoji(hash: string): EmojiRecord | undefined {
    const row = this.#db
      .prepare("SELECT emoji_id, emoji_name FROM emojis WHERE skin_hash = ?")
      .get(hash) as { emoji_id: string; emoji_name: string } | undefined;
    return row === undefined ? undefined : { id: row.emoji_id, name: row.emoji_name };
  }

  putEmoji(hash: string, emoji: EmojiRecord): void {
    this.#db
      .prepare(
        `INSERT INTO emojis (skin_hash, emoji_id, emoji_name) VALUES (?, ?, ?)
         ON CONFLICT (skin_hash) DO UPDATE SET
           emoji_id = excluded.emoji_id, emoji_name = excluded.emoji_name`,
      )
      .run(hash, emoji.id, emoji.name);
  }

  deleteEmoji(hash: string): void {
    this.#db.prepare("DELETE FROM emojis WHERE skin_hash = ?").run(hash);
  }

  listEmojis(): (EmojiRecord & { hash: string })[] {
    const rows = this.#db.prepare("SELECT skin_hash, emoji_id, emoji_name FROM emojis").all() as {
      skin_hash: string;
      emoji_id: string;
      emoji_name: string;
    }[];
    return rows.map((row) => ({ hash: row.skin_hash, id: row.emoji_id, name: row.emoji_name }));
  }

  getAnnouncements(playerId: string): Announcements {
    const row = this.#db
      .prepare("SELECT joined_at, died_at, leave_pending FROM announcements WHERE player_id = ?")
      .get(playerId) as
      { joined_at: number | null; died_at: number | null; leave_pending: number } | undefined;
    return {
      joinedAt: row?.joined_at ?? undefined,
      diedAt: row?.died_at ?? undefined,
      leavePending: row?.leave_pending === 1,
    };
  }

  setAnnouncements(playerId: string, value: Announcements): void {
    this.#db
      .prepare(
        `INSERT INTO announcements (player_id, joined_at, died_at, leave_pending)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (player_id) DO UPDATE SET
           joined_at = excluded.joined_at,
           died_at = excluded.died_at,
           leave_pending = excluded.leave_pending`,
      )
      .run(playerId, value.joinedAt ?? null, value.diedAt ?? null, value.leavePending ? 1 : 0);
  }

  getMember(userId: string): SavedMember | undefined {
    const row = this.#db
      .prepare("SELECT role_ids, nickname, joined_at FROM members WHERE user_id = ?")
      .get(userId) as
      { role_ids: string; nickname: string | null; joined_at: number | null } | undefined;
    if (row === undefined) return undefined;
    return {
      roleIds: JSON.parse(row.role_ids) as string[],
      nickname: row.nickname ?? undefined,
      joinedAt: row.joined_at ?? undefined,
    };
  }

  saveMember(userId: string, value: SavedMember): void {
    this.#db
      .prepare(
        `INSERT INTO members (user_id, role_ids, nickname, joined_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET
           role_ids = excluded.role_ids,
           nickname = excluded.nickname,
           joined_at = excluded.joined_at`,
      )
      .run(userId, JSON.stringify(value.roleIds), value.nickname ?? null, value.joinedAt ?? null);
  }

  getGuildMember(guildId: string, userId: string): SavedMember | undefined {
    const row = this.#db
      .prepare(
        "SELECT role_ids, nickname, joined_at FROM guild_members WHERE guild_id = ? AND user_id = ?",
      )
      .get(guildId, userId) as
      { role_ids: string; nickname: string | null; joined_at: number | null } | undefined;
    if (row === undefined) return undefined;
    return {
      roleIds: JSON.parse(row.role_ids) as string[],
      nickname: row.nickname ?? undefined,
      joinedAt: row.joined_at ?? undefined,
    };
  }

  saveGuildMember(guildId: string, userId: string, value: SavedMember): void {
    this.#db
      .prepare(
        `INSERT INTO guild_members (guild_id, user_id, role_ids, nickname, joined_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (guild_id, user_id) DO UPDATE SET
           role_ids = excluded.role_ids,
           nickname = excluded.nickname,
           joined_at = excluded.joined_at`,
      )
      .run(
        guildId,
        userId,
        JSON.stringify(value.roleIds),
        value.nickname ?? null,
        value.joinedAt ?? null,
      );
  }

  guildLedger(guildId: string): MemberLedger {
    return {
      getMember: (userId) => this.getGuildMember(guildId, userId),
      saveMember: (userId, value) => {
        this.saveGuildMember(guildId, userId, value);
      },
      getValue: (key) => this.getValue(`guild:${guildId}:${key}`),
      setValue: (key, value) => {
        this.setValue(`guild:${guildId}:${key}`, value);
      },
    };
  }

  getValue(key: string): string | undefined {
    const row = this.#db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as
      { value: string } | undefined;
    return row?.value;
  }

  setValue(key: string, value: string): void {
    this.#db
      .prepare(
        "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }
}
