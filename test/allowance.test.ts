import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { LEVELING_CONFIG, totalXpForLevel } from "../src/leveling/config.ts";
import { LevelingStore } from "../src/leveling/store.ts";
import {
  Allowance,
  AllowanceError,
  allowanceScale,
  freePerDay,
  freePlayIntervalMs,
  goldEarned,
  paidCost,
  soundCap,
} from "../src/web/allowance.ts";
import { UsageLedger } from "../src/web/usage-ledger.ts";

const GUILD = LEVELING_CONFIG.guildId;
const OWNER = "100000000000000001";
const TOP = "300000000000000003";
const NOON = Date.UTC(2026, 11, 18, 17, 0);

function setup(levels: Record<string, number>, owned: Record<string, number> = {}) {
  const db = new DatabaseSync(":memory:");
  const leveling = new LevelingStore(db);
  for (const [userId, level] of Object.entries(levels)) {
    leveling.awardXp({
      guildId: GUILD,
      userId,
      source: "text",
      amount: totalXpForLevel(level),
      weekKey: "2026-12-13",
      timestampMs: NOON,
    });
  }
  const allowance = new Allowance({
    leveling,
    ledger: new UsageLedger(db),
    soundsOwnedBy: (userId) => owned[userId] ?? 0,
    guildId: GUILD,
    ownerId: OWNER,
    timeZone: LEVELING_CONFIG.weeklyTimeZone,
  });
  return { allowance };
}

describe("allowance policy", () => {
  it("converts 500 XP into 1 gold", () => {
    assert.deepEqual([0, 499, 500, 283_270].map(goldEarned), [0, 0, 1, 566]);
  });

  it("scales from nothing at level 0 to everything at the top non-owner level", () => {
    assert.equal(allowanceScale(0, 84), 0);
    assert.equal(allowanceScale(42, 84), 0.5);
    assert.equal(allowanceScale(101, 84), 1);
    assert.equal(allowanceScale(5, 0), 0);
    assert.equal(freePlayIntervalMs(1), 30 * 60_000);
    assert.equal(freePlayIntervalMs(0.5), 60 * 60_000);
    assert.equal(freePlayIntervalMs(0), undefined);
    assert.deepEqual(
      [1, 5 / 6, 0.5, 1 / 6, 0.1, 0].map((scale) => freePerDay("add", scale)),
      [3, 3, 2, 1, 0, 0],
    );
    assert.deepEqual(
      [1, 0.75, 0.25, 0.2, 0].map((scale) => freePerDay("remove", scale)),
      [2, 2, 1, 0, 0],
    );
    assert.deepEqual(
      [1, 0.5, 1 / 6, 0.1, 0].map((scale) => freePerDay("skip", scale)),
      [3, 2, 1, 0, 0],
    );
  });

  it("caps owned sounds by level, from 10 at the top down to 1", () => {
    assert.deepEqual([1, 0.5, 0.26, 0.04, 0].map(soundCap), [10, 5, 3, 1, 1]);
  });

  it("doubles the price of each paid use of an action within a day", () => {
    assert.deepEqual(
      [0, 1, 2, 3, 4].map((paid) => paidCost("play", paid)),
      [1, 2, 4, 8, 16],
    );
    assert.deepEqual(
      [0, 1, 2].map((paid) => paidCost("add", paid)),
      [10, 20, 40],
    );
    assert.deepEqual(
      [0, 1, 2].map((paid) => paidCost("remove", paid)),
      [5, 10, 20],
    );
    assert.deepEqual(
      [0, 1, 2].map((paid) => paidCost("skip", paid)),
      [5, 10, 20],
    );
    assert.ok(Number.isSafeInteger(paidCost("add", 1_000)));
  });
});

describe("Allowance", () => {
  it("ignores the owner when finding the top level and gives level 0 nothing free", () => {
    const { allowance } = setup({ [OWNER]: 90, [TOP]: 40, "4": 0 });
    const top = allowance.status(TOP, NOON);
    assert.deepEqual([top.topLevel, top.play.freeEveryMs, top.add.freePerDay], [40, 1_800_000, 3]);
    const nobody = allowance.status("4", NOON);
    assert.deepEqual(
      [nobody.gold, nobody.play.free, nobody.play.freeEveryMs, nobody.play.nextFreeAtMs],
      [0, false, null, null],
    );
    assert.deepEqual([nobody.add.freePerDay, nobody.remove.freePerDay], [0, 0]);
    assert.throws(
      () => allowance.charge("4", "play", "a.mp3", NOON),
      (error: unknown) => error instanceof AllowanceError && error.status === 402,
    );
  });

  it("spends free uses first, then gold, refunds on request, and resets prices at midnight", () => {
    const { allowance } = setup({ [TOP]: 60 });
    const gold = allowance.status(TOP, NOON).gold;
    assert.equal(gold, Math.floor(totalXpForLevel(60) / 500));

    const costs = [1, 2, 3, 4, 5].map(
      (n) => allowance.charge(TOP, "add", `clip ${n}`, NOON + n).cost,
    );
    assert.deepEqual(costs, [0, 0, 0, 10, 20]);
    assert.equal(allowance.status(TOP, NOON).gold, gold - 30);

    const refunded = allowance.charge(TOP, "add", "clip 6", NOON + 6);
    assert.equal(refunded.cost, 40);
    allowance.refund(refunded);
    assert.deepEqual(
      [allowance.status(TOP, NOON).gold, allowance.status(TOP, NOON).add.cost],
      [gold - 30, 40],
    );

    const tomorrow = NOON + 24 * 60 * 60_000;
    const next = allowance.status(TOP, tomorrow);
    assert.deepEqual([next.add.freeLeftToday, next.add.paidToday, next.gold], [3, 0, gold - 30]);
  });

  it("gives skips their own daily quota and reports owned sounds against the cap", () => {
    const { allowance } = setup({ [OWNER]: 90, [TOP]: 40, "5": 20 }, { "5": 4 });
    const half = allowance.status("5", NOON);
    assert.deepEqual([half.skip.freePerDay, half.skip.cost], [2, 0]);
    assert.deepEqual(half.sounds, { owned: 4, cap: 5 });
    const costs = [1, 2, 3].map((n) => allowance.charge("5", "skip", "vid", NOON + n).cost);
    assert.deepEqual(costs, [0, 0, 5]);
    assert.deepEqual(
      [allowance.status("5", NOON).skip.cost, allowance.status("5", NOON).gold],
      [10, 9],
    );
    assert.equal(allowance.status("5", NOON).add.freeLeftToday, 2, "skips leave adds alone");
  });

  it("makes the next free play wait the member's interval after the last free one", () => {
    const { allowance } = setup({ [TOP]: 40 });
    assert.equal(allowance.charge(TOP, "play", "a.mp3", NOON).cost, 0);
    assert.equal(allowance.charge(TOP, "play", "a.mp3", NOON + 1_000).cost, 1);
    const waiting = allowance.status(TOP, NOON + 2_000);
    assert.deepEqual(
      [waiting.play.free, waiting.play.cost, waiting.play.nextFreeAtMs],
      [false, 2, NOON + 30 * 60_000],
    );
    assert.equal(allowance.charge(TOP, "play", "a.mp3", NOON + 30 * 60_000).cost, 0);
  });
});
