import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChannelResolver, SendableChannel } from "../src/discord/channels.ts";
import {
  formatWelcome,
  isNewJoin,
  Membership,
  pickLeastUsedNickname,
  rolesToGrant,
  type MemberHandle,
} from "../src/discord/members.ts";
import { silentLogger } from "../src/log.ts";
import { Store } from "../src/store.ts";

const JOIN_ROLE = "900";
const TOO_HIGH = "999";

interface FakeMember extends MemberHandle {
  readonly added: string[];
  readonly nicknames: string[];
}

function fakeMember(
  id: string,
  joinedAt: number,
  options: { roleIds?: string[]; nickname?: string; bot?: boolean; canSetNickname?: boolean } = {},
): FakeMember {
  const added: string[] = [];
  const nicknames: string[] = [];
  let currentNickname: string | null = options.nickname ?? null;
  return {
    id,
    bot: options.bot ?? false,
    joinedAt,
    get nickname() {
      return currentNickname;
    },
    roleIds: options.roleIds ?? [],
    canSetNickname: options.canSetNickname ?? true,
    added,
    nicknames,
    addRole: (roleId) => {
      added.push(roleId);
      return Promise.resolve();
    },
    setNickname: (nickname) => {
      currentNickname = nickname;
      nicknames.push(nickname);
      return Promise.resolve();
    },
  };
}

function setup(store = new Store(":memory:")) {
  const sent: Parameters<SendableChannel["send"]>[0][] = [];
  const channel: SendableChannel = {
    id: "1",
    name: "welcome",
    send: (options) => {
      sent.push(options);
      return Promise.resolve();
    },
  };
  const welcome: ChannelResolver = {
    resolve: () => Promise.resolve(channel),
    invalidate: () => undefined,
  };
  const membership = new Membership({
    ledger: store,
    welcome,
    welcomeLabel: "#welcome",
    joinRoleId: JOIN_ROLE,
    canAssign: (roleId) => roleId !== TOO_HIGH,
    log: silentLogger,
  });
  return { store, sent, membership };
}

test("formats the welcome message with a user mention", () => {
  assert.equal(formatWelcome("123"), "Welcome <@123> to little st james");
});

test("decides whether a member is a new arrival", () => {
  const saved = { roleIds: [], nickname: undefined, joinedAt: 1_000 };
  assert.equal(isNewJoin(undefined, 1_000, false), false);
  assert.equal(isNewJoin(undefined, 1_000, true), true);
  assert.equal(isNewJoin(saved, 1_000, true), false);
  assert.equal(isNewJoin(saved, 2_000, false), true);
  assert.equal(isNewJoin(saved, null, true), false);
  assert.equal(isNewJoin({ ...saved, joinedAt: undefined }, 2_000, true), true);
});

test("grants saved roles plus the join role, skipping held and unassignable roles", () => {
  assert.deepEqual(
    rolesToGrant(["1", "2", TOO_HIGH], JOIN_ROLE, ["2"], (id) => id !== TOO_HIGH),
    {
      grant: ["1", JOIN_ROLE],
      skipped: [TOO_HIGH],
    },
  );
  assert.deepEqual(
    rolesToGrant([JOIN_ROLE], JOIN_ROLE, [], () => true),
    {
      grant: [JOIN_ROLE],
      skipped: [],
    },
  );
  assert.deepEqual(
    rolesToGrant(["1"], undefined, [], () => true),
    { grant: ["1"], skipped: [] },
  );
});

test("first sync records existing members without assigning roles or welcoming", async () => {
  const { store, sent, membership } = setup();
  const existing = fakeMember("a", 1_000, { roleIds: ["1"], nickname: "Al" });
  await membership.sync([existing]);
  assert.deepEqual(existing.added, []);
  assert.deepEqual(sent, []);
  assert.deepEqual(store.getMember("a"), { roleIds: ["1"], nickname: "Al", joinedAt: 1_000 });
});

test("a new member gets the join role and a welcome that pings only them", async () => {
  const { store, sent, membership } = setup();
  await membership.sync([]);
  const newcomer = fakeMember("n", 5_000);
  await membership.joined(newcomer);
  assert.deepEqual(newcomer.added, [JOIN_ROLE]);
  assert.deepEqual(newcomer.nicknames, []);
  assert.deepEqual(sent, [
    { content: "Welcome <@n> to little st james", allowedMentions: { users: ["n"] } },
  ]);
  assert.deepEqual(store.getMember("n"), {
    roleIds: [JOIN_ROLE],
    nickname: undefined,
    joinedAt: 5_000,
  });
});

test("a returning member gets their roles and nickname back", async () => {
  const { store, sent, membership } = setup();
  await membership.sync([fakeMember("a", 1_000)]);
  await membership.updated(
    fakeMember("a", 1_000, { roleIds: [JOIN_ROLE, "1", TOO_HIGH], nickname: "Al" }),
  );

  const back = fakeMember("a", 9_000);
  await membership.joined(back);
  assert.deepEqual(back.added, [JOIN_ROLE, "1"]);
  assert.deepEqual(back.nicknames, ["Al"]);
  assert.equal(sent.length, 1);
  assert.deepEqual(store.getMember("a"), {
    roleIds: [JOIN_ROLE, "1"],
    nickname: "Al",
    joinedAt: 9_000,
  });
});

test("does not overwrite a nickname the member already has or cannot be given", async () => {
  const { store, membership } = setup();
  await membership.sync([fakeMember("a", 1_000, { nickname: "Al" })]);

  const renamed = fakeMember("a", 2_000, { nickname: "Already" });
  await membership.joined(renamed);
  assert.deepEqual(renamed.nicknames, []);

  store.saveMember("a", { roleIds: [], nickname: "Al", joinedAt: 2_000 });
  const owner = fakeMember("a", 3_000, { canSetNickname: false });
  await membership.joined(owner);
  assert.deepEqual(owner.nicknames, []);
});

test("a join already handled by sync is not welcomed twice", async () => {
  const { store, sent, membership } = setup();
  store.setValue("members_seeded", "1");
  const newcomer = fakeMember("n", 5_000);
  await membership.sync([newcomer]);
  await membership.joined(newcomer);
  assert.deepEqual(newcomer.added, [JOIN_ROLE]);
  assert.equal(sent.length, 1);
});

test("sync after downtime admits members who joined or rejoined while the bot was down", async () => {
  const store = new Store(":memory:");
  const first = setup(store);
  await first.membership.sync([fakeMember("a", 1_000, { roleIds: ["1"], nickname: "Al" })]);

  const second = setup(store);
  const rejoined = fakeMember("a", 8_000);
  const stranger = fakeMember("s", 8_500);
  const bot = fakeMember("b", 8_600, { bot: true });
  await second.membership.sync([rejoined, stranger, bot]);
  assert.deepEqual(rejoined.added, ["1", JOIN_ROLE]);
  assert.deepEqual(rejoined.nicknames, ["Al"]);
  assert.deepEqual(stranger.added, [JOIN_ROLE]);
  assert.deepEqual(bot.added, []);
  assert.equal(store.getMember("b"), undefined);
  assert.deepEqual(
    second.sent.map((message) => message.content),
    ["Welcome <@a> to little st james", "Welcome <@s> to little st james"],
  );
});

test("sync records role and nickname changes made while the bot was down", async () => {
  const store = new Store(":memory:");
  await setup(store).membership.sync([fakeMember("a", 1_000, { roleIds: ["1"] })]);
  const { sent, membership } = setup(store);
  const changed = fakeMember("a", 1_000, { roleIds: ["2"], nickname: "New" });
  await membership.sync([changed]);
  assert.deepEqual(changed.added, []);
  assert.deepEqual(sent, []);
  assert.deepEqual(store.getMember("a"), { roleIds: ["2"], nickname: "New", joinedAt: 1_000 });
});

test("bots are ignored", async () => {
  const { store, sent, membership } = setup();
  await membership.sync([]);
  const bot = fakeMember("b", 5_000, { bot: true });
  await membership.joined(bot);
  await membership.updated(bot);
  assert.deepEqual(bot.added, []);
  assert.deepEqual(sent, []);
  assert.equal(store.getMember("b"), undefined);
});

test("pickLeastUsedNickname picks fewest-used candidate and breaks ties randomly", () => {
  const candidates = ["demarcus cousins", "lamelo ball", "ja morant"];
  assert.equal(pickLeastUsedNickname([], ["ja morant"]), undefined);
  assert.equal(
    pickLeastUsedNickname(candidates, [
      "demarcus cousins",
      "DEMARCUS COUSINS",
      "ja morant",
      null,
      "other",
    ]),
    "lamelo ball",
  );
  assert.equal(
    pickLeastUsedNickname(candidates, ["demarcus cousins", "ja morant"], () => 0),
    "lamelo ball",
  );
  assert.equal(
    pickLeastUsedNickname(candidates, ["ja morant"], () => 0),
    "demarcus cousins",
  );
  assert.equal(
    pickLeastUsedNickname(candidates, ["ja morant"], () => 0.99),
    "lamelo ball",
  );
  assert.equal(
    pickLeastUsedNickname(candidates, [], () => 0.99),
    "ja morant",
  );
});

test("first-join role and least-used nickname apply only to first-time joiners without welcome", async () => {
  const store = new Store(":memory:");
  const guildLedger = store.guildLedger("401520007227506698");
  const existing1 = fakeMember("existing1", 1_000, {
    roleIds: ["10"],
    nickname: "demarcus cousins",
  });
  const existing2 = fakeMember("existing2", 1_000, { roleIds: ["20"] });
  const members: FakeMember[] = [existing1, existing2];
  const membership = new Membership({
    ledger: guildLedger,
    firstJoinRoleId: "404406796346982400",
    firstJoinNicknames: ["demarcus cousins", "lamelo ball", "ja morant"],
    listNicknames: () => members.filter((m) => !m.bot).map((m) => m.nickname),
    random: () => 0,
    canAssign: (roleId) => roleId !== TOO_HIGH,
    log: silentLogger,
  });

  await membership.sync(members);
  assert.deepEqual(existing1.added, []);
  assert.deepEqual(existing1.nicknames, []);
  assert.deepEqual(existing2.added, []);
  assert.deepEqual(existing2.nicknames, []);

  const firstNew = fakeMember("new1", 2_000);
  members.push(firstNew);
  await membership.joined(firstNew);
  assert.deepEqual(firstNew.added, ["404406796346982400"]);
  assert.deepEqual(firstNew.nicknames, ["lamelo ball"]);
  assert.deepEqual(guildLedger.getMember("new1"), {
    roleIds: ["404406796346982400"],
    nickname: "lamelo ball",
    joinedAt: 2_000,
  });

  const secondNew = fakeMember("new2", 3_000);
  members.push(secondNew);
  await membership.joined(secondNew);
  assert.deepEqual(secondNew.added, ["404406796346982400"]);
  assert.deepEqual(secondNew.nicknames, ["ja morant"]);

  const returningWithNoNick = fakeMember("existing2", 4_000);
  await membership.joined(returningWithNoNick);
  assert.deepEqual(returningWithNoNick.added, ["20"]);
  assert.deepEqual(returningWithNoNick.nicknames, []);

  await membership.updated(
    fakeMember("new1", 2_000, { roleIds: ["404406796346982400", "55"], nickname: "custom nick" }),
  );
  const returningNew1 = fakeMember("new1", 5_000);
  await membership.joined(returningNew1);
  assert.deepEqual(returningNew1.added, ["404406796346982400", "55"]);
  assert.deepEqual(returningNew1.nicknames, ["custom nick"]);
});
