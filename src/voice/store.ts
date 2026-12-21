import type { DatabaseSync } from "node:sqlite";

export const VOICE_SCHEMA = `
CREATE TABLE IF NOT EXISTS voice_users (
  user_id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  avatar_url TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS voice_clips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  started_at INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  transcript TEXT,
  transcript_status TEXT NOT NULL DEFAULT 'pending',
  sound_file TEXT,
  peaks TEXT,
  favorite INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sound_favorites (
  path TEXT PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS sound_owners (
  path TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  username TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sound_owners_user ON sound_owners (user_id);
CREATE INDEX IF NOT EXISTS voice_clips_user ON voice_clips (user_id, started_at);
CREATE TABLE IF NOT EXISTS voice_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  started_at INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL
);
`;

export type TranscriptStatus = "done" | "failed";

export interface NewVoiceClip {
  readonly userId: string;
  readonly username: string;
  readonly avatarUrl: string | undefined;
  readonly path: string;
  readonly startedAtMs: number;
  readonly durationMs: number;
}

export interface VoiceClip {
  readonly id: number;
  readonly userId: string;
  readonly username: string;
  readonly avatarUrl: string | undefined;
  readonly path: string;
  readonly startedAtMs: number;
  readonly durationMs: number;
  readonly transcript: string | undefined;
  readonly transcriptStatus: TranscriptStatus;
  readonly soundFile: string | undefined;
  readonly peaks: number[] | undefined;
  readonly favorite: boolean;
}

export interface SoundOwner {
  readonly userId: string;
  readonly username: string;
}

export interface QueuedClip {
  readonly id: number;
  readonly userId: string;
  readonly path: string;
  readonly startedAtMs: number;
  readonly durationMs: number;
}

export interface PublishedClip {
  readonly path: string;
  readonly durationMs: number;
  readonly transcript: string | undefined;
  readonly status: TranscriptStatus;
}

export interface VoiceUserSummary {
  readonly userId: string;
  readonly username: string;
  readonly avatarUrl: string | undefined;
  readonly clipCount: number;
}

export interface ClipQuery {
  readonly userId?: string | undefined;
  readonly favorite?: boolean | undefined;
  readonly beforeId?: number | undefined;
  readonly limit: number;
}

interface ClipRow {
  id: number;
  user_id: string;
  username: string | null;
  avatar_url: string | null;
  path: string;
  started_at: number;
  duration_ms: number;
  transcript: string | null;
  transcript_status: TranscriptStatus;
  sound_file: string | null;
  peaks: string | null;
  favorite: number;
}

const CLIP_SELECT = `
SELECT c.id, c.user_id, u.username, u.avatar_url, c.path, c.started_at, c.duration_ms,
       c.transcript, c.transcript_status, c.sound_file, c.peaks, c.favorite
FROM voice_clips c LEFT JOIN voice_users u ON u.user_id = c.user_id`;

function toClip(row: ClipRow): VoiceClip {
  return {
    id: row.id,
    userId: row.user_id,
    username: row.username ?? row.user_id,
    avatarUrl: row.avatar_url ?? undefined,
    path: row.path,
    startedAtMs: row.started_at,
    durationMs: row.duration_ms,
    transcript: row.transcript ?? undefined,
    transcriptStatus: row.transcript_status,
    soundFile: row.sound_file ?? undefined,
    peaks: row.peaks === null ? undefined : (JSON.parse(row.peaks) as number[]),
    favorite: row.favorite === 1,
  };
}

export class VoiceClipStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    this.#db.exec(VOICE_SCHEMA);
    const columns = this.#db.prepare("PRAGMA table_info(voice_clips)").all() as { name: string }[];
    const added: Record<string, string> = {
      peaks: "peaks TEXT",
      favorite: "favorite INTEGER NOT NULL DEFAULT 0",
    };
    for (const [name, definition] of Object.entries(added)) {
      if (!columns.some((column) => column.name === name)) {
        this.#db.exec(`ALTER TABLE voice_clips ADD COLUMN ${definition}`);
      }
    }
  }

  queueClip(clip: NewVoiceClip, now: number): number {
    this.#db
      .prepare(
        `INSERT INTO voice_users (user_id, username, avatar_url, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET
           username = excluded.username, avatar_url = excluded.avatar_url,
           updated_at = excluded.updated_at`,
      )
      .run(clip.userId, clip.username, clip.avatarUrl ?? null, now);
    const result = this.#db
      .prepare(
        `INSERT INTO voice_queue (user_id, path, started_at, duration_ms) VALUES (?, ?, ?, ?)`,
      )
      .run(clip.userId, clip.path, clip.startedAtMs, Math.round(clip.durationMs));
    return Number(result.lastInsertRowid);
  }

  nextQueued(): QueuedClip | undefined {
    const row = this.#db
      .prepare(
        `SELECT id, user_id, path, started_at, duration_ms FROM voice_queue ORDER BY id LIMIT 1`,
      )
      .get() as
      | { id: number; user_id: string; path: string; started_at: number; duration_ms: number }
      | undefined;
    if (row === undefined) return undefined;
    return {
      id: row.id,
      userId: row.user_id,
      path: row.path,
      startedAtMs: row.started_at,
      durationMs: row.duration_ms,
    };
  }

  publish(queuedId: number, clip: PublishedClip): number {
    this.#db.exec("BEGIN");
    try {
      const queued = this.#db
        .prepare(`DELETE FROM voice_queue WHERE id = ? RETURNING user_id, started_at`)
        .get(queuedId) as { user_id: string; started_at: number } | undefined;
      if (queued === undefined) throw new Error(`queued clip ${queuedId} not found`);
      const result = this.#db
        .prepare(
          `INSERT INTO voice_clips
             (user_id, path, started_at, duration_ms, transcript, transcript_status)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          queued.user_id,
          clip.path,
          queued.started_at,
          Math.round(clip.durationMs),
          clip.transcript ?? null,
          clip.status,
        );
      this.#db.exec("COMMIT");
      return Number(result.lastInsertRowid);
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  dropQueued(queuedId: number): void {
    this.#db.prepare(`DELETE FROM voice_queue WHERE id = ?`).run(queuedId);
  }

  get(id: number): VoiceClip | undefined {
    const row = this.#db.prepare(`${CLIP_SELECT} WHERE c.id = ?`).get(id) as ClipRow | undefined;
    return row === undefined ? undefined : toClip(row);
  }

  list(query: ClipQuery): VoiceClip[] {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (query.userId !== undefined) {
      conditions.push("c.user_id = ?");
      params.push(query.userId);
    }
    if (query.favorite !== undefined) {
      conditions.push(query.favorite ? "c.favorite = 1" : "c.favorite = 0");
    }
    if (query.beforeId !== undefined) {
      conditions.push("c.id < ?");
      params.push(query.beforeId);
    }
    const where = conditions.length === 0 ? "" : `WHERE ${conditions.join(" AND ")}`;
    const rows = this.#db
      .prepare(`${CLIP_SELECT} ${where} ORDER BY c.id DESC LIMIT ?`)
      .all(...params, query.limit) as unknown as ClipRow[];
    return rows.map(toClip);
  }

  users(): VoiceUserSummary[] {
    const rows = this.#db
      .prepare(
        `SELECT u.user_id, u.username, u.avatar_url, COUNT(c.id) AS clip_count
         FROM voice_users u JOIN voice_clips c ON c.user_id = u.user_id
         GROUP BY u.user_id ORDER BY u.username COLLATE NOCASE`,
      )
      .all() as {
      user_id: string;
      username: string;
      avatar_url: string | null;
      clip_count: number;
    }[];
    return rows.map((row) => ({
      userId: row.user_id,
      username: row.username,
      avatarUrl: row.avatar_url ?? undefined,
      clipCount: row.clip_count,
    }));
  }

  setSoundFile(id: number, soundFile: string | undefined): void {
    this.#db
      .prepare(`UPDATE voice_clips SET sound_file = ? WHERE id = ?`)
      .run(soundFile ?? null, id);
  }

  setFavorite(id: number, favorite: boolean): void {
    this.#db.prepare(`UPDATE voice_clips SET favorite = ? WHERE id = ?`).run(favorite ? 1 : 0, id);
  }

  soundFavorites(): Set<string> {
    const rows = this.#db.prepare(`SELECT path FROM sound_favorites`).all() as { path: string }[];
    return new Set(rows.map((row) => row.path));
  }

  setSoundFavorite(path: string, favorite: boolean): void {
    this.#db
      .prepare(
        favorite
          ? `INSERT INTO sound_favorites (path) VALUES (?) ON CONFLICT DO NOTHING`
          : `DELETE FROM sound_favorites WHERE path = ?`,
      )
      .run(path);
  }

  soundOwners(): Map<string, SoundOwner> {
    const rows = this.#db.prepare(`SELECT path, user_id, username FROM sound_owners`).all() as {
      path: string;
      user_id: string;
      username: string;
    }[];
    return new Map(rows.map((row) => [row.path, { userId: row.user_id, username: row.username }]));
  }

  soundOwner(path: string): SoundOwner | undefined {
    const row = this.#db
      .prepare(`SELECT user_id, username FROM sound_owners WHERE path = ?`)
      .get(path) as { user_id: string; username: string } | undefined;
    return row === undefined ? undefined : { userId: row.user_id, username: row.username };
  }

  setSoundOwner(path: string, owner: SoundOwner): void {
    this.#db
      .prepare(
        `INSERT INTO sound_owners (path, user_id, username) VALUES (?, ?, ?)
         ON CONFLICT (path) DO UPDATE SET user_id = excluded.user_id, username = excluded.username`,
      )
      .run(path, owner.userId, owner.username);
  }

  soundsOwnedBy(userId: string): number {
    const row = this.#db
      .prepare(`SELECT COUNT(*) AS count FROM sound_owners WHERE user_id = ?`)
      .get(userId) as { count: number };
    return row.count;
  }

  forgetSound(path: string): void {
    this.#db.prepare(`UPDATE voice_clips SET sound_file = NULL WHERE sound_file = ?`).run(path);
    this.#db.prepare(`DELETE FROM sound_favorites WHERE path = ?`).run(path);
    this.#db.prepare(`DELETE FROM sound_owners WHERE path = ?`).run(path);
  }

  replaceAudio(id: number, durationMs: number): void {
    this.#db
      .prepare(`UPDATE voice_clips SET duration_ms = ?, peaks = NULL WHERE id = ?`)
      .run(Math.round(durationMs), id);
  }

  renameSound(from: string, to: string): void {
    this.#db.prepare(`UPDATE voice_clips SET sound_file = ? WHERE sound_file = ?`).run(to, from);
    this.#db.prepare(`UPDATE sound_favorites SET path = ? WHERE path = ?`).run(to, from);
    this.#db.prepare(`UPDATE sound_owners SET path = ? WHERE path = ?`).run(to, from);
  }

  setPeaks(id: number, peaks: readonly number[]): void {
    this.#db
      .prepare(`UPDATE voice_clips SET peaks = ? WHERE id = ?`)
      .run(JSON.stringify(peaks), id);
  }

  delete(id: number): void {
    this.#db.prepare(`DELETE FROM voice_clips WHERE id = ?`).run(id);
  }
}
