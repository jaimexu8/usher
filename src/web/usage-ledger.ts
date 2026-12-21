import type { DatabaseSync } from "node:sqlite";

export type MemberAction = "play" | "add" | "remove" | "skip";

const USAGE_SCHEMA = `
CREATE TABLE IF NOT EXISTS web_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  action TEXT NOT NULL,
  day_key TEXT NOT NULL,
  cost INTEGER NOT NULL,
  target TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS web_usage_user_day ON web_usage (user_id, action, day_key);
`;

export interface UsageEntry {
  readonly userId: string;
  readonly action: MemberAction;
  readonly dayKey: string;
  readonly cost: number;
  readonly target: string;
  readonly atMs: number;
}

export interface DayUsage {
  readonly free: number;
  readonly paid: number;
}

export class UsageLedger {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    this.#db.exec(USAGE_SCHEMA);
  }

  record(entry: UsageEntry): number {
    const result = this.#db
      .prepare(
        `INSERT INTO web_usage (user_id, action, day_key, cost, target, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(entry.userId, entry.action, entry.dayKey, entry.cost, entry.target, entry.atMs);
    return Number(result.lastInsertRowid);
  }

  remove(id: number): void {
    this.#db.prepare("DELETE FROM web_usage WHERE id = ?").run(id);
  }

  spent(userId: string): number {
    const row = this.#db
      .prepare("SELECT COALESCE(SUM(cost), 0) AS spent FROM web_usage WHERE user_id = ?")
      .get(userId) as { spent: number };
    return row.spent;
  }

  day(userId: string, action: MemberAction, dayKey: string): DayUsage {
    const row = this.#db
      .prepare(
        `SELECT COALESCE(SUM(cost = 0), 0) AS free, COALESCE(SUM(cost > 0), 0) AS paid
         FROM web_usage WHERE user_id = ? AND action = ? AND day_key = ?`,
      )
      .get(userId, action, dayKey) as { free: number; paid: number };
    return { free: row.free, paid: row.paid };
  }

  lastFreeAt(userId: string, action: MemberAction): number | undefined {
    const row = this.#db
      .prepare(
        `SELECT MAX(created_at) AS at FROM web_usage
         WHERE user_id = ? AND action = ? AND cost = 0`,
      )
      .get(userId, action) as { at: number | null };
    return row.at ?? undefined;
  }
}
