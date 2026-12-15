import assert from "node:assert/strict";
import { test } from "node:test";
import { Store } from "../src/store.ts";

const alex = { id: "a", name: "Alex" };
const steve = { id: "s", name: "Steve_1" };

test("tracks sessions and playtime", () => {
  const store = new Store(":memory:");
  store.recordJoin(alex, 1_000);
  store.recordJoin(alex, 2_000);
  store.recordLeave(alex, 61_000);
  store.recordLeave(alex, 90_000);
  const stats = store.findPlayer("alex");
  assert.ok(stats);
  assert.equal(stats.firstSeen, 1_000);
  assert.equal(stats.lastSeen, 61_000);
  assert.equal(stats.playtimeMs, 60_000);
  assert.equal(stats.sessionStart, undefined);
});

test("reconcile keeps sessions of players still online and closes the rest at last_seen", () => {
  const store = new Store(":memory:");
  store.recordJoin(alex, 0);
  store.recordJoin(steve, 0);
  store.touch([alex, steve], 30_000);
  store.reconcile([alex], 100_000);
  assert.equal(store.getPlayer("a")?.sessionStart, 0);
  assert.equal(store.getPlayer("s")?.sessionStart, undefined);
  assert.equal(store.getPlayer("s")?.playtimeMs, 30_000);
});

test("closeAllSessions credits everyone up to now", () => {
  const store = new Store(":memory:");
  store.recordJoin(alex, 0);
  store.recordJoin(steve, 10);
  store.closeAllSessions(100);
  assert.equal(store.getPlayer("a")?.playtimeMs, 100);
  assert.equal(store.getPlayer("s")?.playtimeMs, 90);
});

test("name search escapes LIKE wildcards", () => {
  const store = new Store(":memory:");
  store.recordJoin(steve, 0);
  store.recordJoin({ id: "x", name: "Steve" }, 0);
  assert.deepEqual(store.searchNames("steve_", 10), ["Steve_1"]);
  assert.deepEqual(store.searchNames("%", 10), []);
});

test("skins and emojis", () => {
  const store = new Store(":memory:");
  store.recordJoin(alex, 0);
  assert.equal(store.getSkin("a"), undefined);
  store.setSkin("a", "abc", 5);
  assert.deepEqual(store.getSkin("a"), { hash: "abc", checkedAt: 5 });
  assert.equal(store.skinInUse("abc"), true);
  store.putEmoji("abc", { id: "1", name: "s_abc" });
  assert.deepEqual(store.getEmoji("abc"), { id: "1", name: "s_abc" });
  store.setSkin("a", undefined, 6);
  assert.deepEqual(store.getSkin("a"), { hash: undefined, checkedAt: 6 });
  assert.equal(store.skinInUse("abc"), false);
});

test("guildLedger isolates member records and kv keys per guild", () => {
  const store = new Store(":memory:");
  const guildA = store.guildLedger("401520007227506698");
  const guildB = store.guildLedger("999999999999999999");

  store.saveMember("u1", { roleIds: ["primary"], nickname: "PrimaryNick", joinedAt: 100 });
  store.setValue("members_seeded", "1");

  assert.equal(guildA.getMember("u1"), undefined);
  assert.equal(guildA.getValue("members_seeded"), undefined);

  guildA.saveMember("u1", { roleIds: ["a1"], nickname: "ja morant", joinedAt: 200 });
  guildA.setValue("members_seeded", "1");

  assert.deepEqual(store.getMember("u1"), {
    roleIds: ["primary"],
    nickname: "PrimaryNick",
    joinedAt: 100,
  });
  assert.deepEqual(guildA.getMember("u1"), {
    roleIds: ["a1"],
    nickname: "ja morant",
    joinedAt: 200,
  });
  assert.equal(guildB.getMember("u1"), undefined);
  assert.equal(guildB.getValue("members_seeded"), undefined);
});
