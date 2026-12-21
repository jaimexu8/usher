import { dayKeyForTimestamp } from "../leveling/config.ts";
import type { LevelingStore } from "../leveling/store.ts";
import type { MemberAction, UsageLedger } from "./usage-ledger.ts";

export const XP_PER_GOLD = 500;
export const TOP_FREE_PLAY_INTERVAL_MS = 30 * 60_000;
export type QuotaAction = Exclude<MemberAction, "play">;
export const TOP_FREE_PER_DAY: Readonly<Record<QuotaAction, number>> = {
  add: 3,
  remove: 2,
  skip: 3,
};
export const BASE_COST: Readonly<Record<MemberAction, number>> = {
  play: 1,
  add: 10,
  remove: 5,
  skip: 5,
};
export const TOP_SOUND_CAP = 10;
const MAX_DOUBLINGS = 30;

export class AllowanceError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function goldEarned(xp: number): number {
  return Math.floor(Math.max(0, xp) / XP_PER_GOLD);
}

export function allowanceScale(level: number, topLevel: number): number {
  if (level <= 0 || topLevel <= 0) return 0;
  return Math.min(1, level / topLevel);
}

export function freePlayIntervalMs(scale: number): number | undefined {
  return scale > 0 ? Math.round(TOP_FREE_PLAY_INTERVAL_MS / scale) : undefined;
}

export function freePerDay(action: QuotaAction, scale: number): number {
  return Math.round(TOP_FREE_PER_DAY[action] * scale);
}

export function soundCap(scale: number): number {
  return Math.max(1, Math.round(TOP_SOUND_CAP * scale));
}

export function paidCost(action: MemberAction, paidToday: number): number {
  return BASE_COST[action] * 2 ** Math.min(paidToday, MAX_DOUBLINGS);
}

export interface PlayAllowance {
  readonly free: boolean;
  readonly cost: number;
  readonly paidToday: number;
  readonly freeEveryMs: number | null;
  readonly nextFreeAtMs: number | null;
}

export interface QuotaAllowance {
  readonly free: boolean;
  readonly cost: number;
  readonly paidToday: number;
  readonly freePerDay: number;
  readonly freeLeftToday: number;
}

export interface MemberStatus {
  readonly level: number;
  readonly topLevel: number;
  readonly xp: number;
  readonly gold: number;
  readonly xpToNextGold: number;
  readonly play: PlayAllowance;
  readonly add: QuotaAllowance;
  readonly remove: QuotaAllowance;
  readonly skip: QuotaAllowance;
  readonly sounds: SoundAllowance;
}

export interface SoundAllowance {
  readonly owned: number;
  readonly cap: number;
}

export interface Charge {
  readonly id: number;
  readonly cost: number;
}

export interface AllowanceDeps {
  readonly leveling: Pick<LevelingStore, "getUser" | "getTopLevel">;
  readonly ledger: UsageLedger;
  readonly soundsOwnedBy: (userId: string) => number;
  readonly guildId: string;
  readonly ownerId: string;
  readonly timeZone: string;
}

export class Allowance {
  readonly #deps: AllowanceDeps;

  constructor(deps: AllowanceDeps) {
    this.#deps = deps;
  }

  status(userId: string, now: number): MemberStatus {
    const { leveling, ledger, guildId, ownerId, timeZone } = this.#deps;
    const user = leveling.getUser(guildId, userId);
    const xp = user?.xp ?? 0;
    const level = user?.level ?? 0;
    const topLevel = leveling.getTopLevel(guildId, ownerId);
    const scale = allowanceScale(level, topLevel);
    const dayKey = dayKeyForTimestamp(now, timeZone);

    const plays = ledger.day(userId, "play", dayKey);
    const interval = freePlayIntervalMs(scale);
    const lastFree = ledger.lastFreeAt(userId, "play");
    const nextFreeAtMs =
      interval === undefined ? null : lastFree === undefined ? now : lastFree + interval;
    const playFree = nextFreeAtMs !== null && nextFreeAtMs <= now;

    const quota = (action: QuotaAction): QuotaAllowance => {
      const used = ledger.day(userId, action, dayKey);
      const perDay = freePerDay(action, scale);
      const left = Math.max(0, perDay - used.free);
      return {
        free: left > 0,
        cost: left > 0 ? 0 : paidCost(action, used.paid),
        paidToday: used.paid,
        freePerDay: perDay,
        freeLeftToday: left,
      };
    };

    return {
      level,
      topLevel,
      xp,
      gold: goldEarned(xp) - ledger.spent(userId),
      xpToNextGold: XP_PER_GOLD - (Math.max(0, xp) % XP_PER_GOLD),
      play: {
        free: playFree,
        cost: playFree ? 0 : paidCost("play", plays.paid),
        paidToday: plays.paid,
        freeEveryMs: interval ?? null,
        nextFreeAtMs: playFree ? now : nextFreeAtMs,
      },
      add: quota("add"),
      remove: quota("remove"),
      skip: quota("skip"),
      sounds: { owned: this.#deps.soundsOwnedBy(userId), cap: soundCap(scale) },
    };
  }

  charge(userId: string, action: MemberAction, target: string, now: number): Charge {
    const status = this.status(userId, now);
    const { cost } = status[action];
    if (cost > status.gold) {
      throw new AllowanceError(
        402,
        `that costs ${cost} gold and you have ${Math.max(0, status.gold)}`,
      );
    }
    const id = this.#deps.ledger.record({
      userId,
      action,
      dayKey: dayKeyForTimestamp(now, this.#deps.timeZone),
      cost,
      target,
      atMs: now,
    });
    return { id, cost };
  }

  refund(charge: Charge): void {
    this.#deps.ledger.remove(charge.id);
  }
}
