import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { setImmediate as tick } from "node:timers/promises";
import { describe, it } from "node:test";
import {
  AudioPlayerStatus,
  StreamType,
  createAudioResource,
  type AudioPlayer,
  type AudioResource,
  type VoiceConnection,
} from "@discordjs/voice";
import { ChannelType, Collection, Events, type Client, type Guild } from "discord.js";
import { VoiceAnchor } from "../src/leveling/voice-anchor.ts";
import { silentLogger } from "../src/log.ts";
import {
  OPUS_SILENCE_FRAME,
  OggOpusWriter,
  OggParseError,
  opusPacketSamples,
  readOggOpus,
  trimOggOpus,
} from "../src/voice/ogg-opus.ts";
import {
  VoiceRecorder,
  clipFileName,
  userDirName,
  type ClipReceiver,
  type SavedClip,
} from "../src/voice/recorder.ts";
import type { AddressInfo } from "node:net";
import { startVoiceControl } from "../src/voice/control-http.ts";
import {
  DEFAULT_SOUNDBOARD_SETTINGS,
  Soundboard,
  listSounds,
  pickSound,
  randomDelayMs,
  readSoundboardSettings,
  saveSoundboardSettings,
  soundFilePath,
  type PlayResult,
} from "../src/voice/soundboard.ts";

interface OggPage {
  readonly flags: number;
  readonly granule: bigint;
  readonly sequence: number;
  readonly packets: Buffer[];
}

function parseOgg(data: Buffer): OggPage[] {
  const pages: OggPage[] = [];
  let offset = 0;
  let carry: Buffer[] = [];
  while (offset < data.length) {
    assert.equal(data.toString("ascii", offset, offset + 4), "OggS");
    const flags = data.readUInt8(offset + 5);
    const granule = data.readBigInt64LE(offset + 6);
    const sequence = data.readUInt32LE(offset + 18);
    const segmentCount = data.readUInt8(offset + 26);
    const table = [...data.subarray(offset + 27, offset + 27 + segmentCount)];
    let body = offset + 27 + segmentCount;
    const packets: Buffer[] = [];
    for (const size of table) {
      carry.push(data.subarray(body, body + size));
      body += size;
      if (size < 255) {
        packets.push(Buffer.concat(carry));
        carry = [];
      }
    }
    pages.push({ flags, granule, sequence, packets });
    offset = body;
  }
  return pages;
}

const SPEECH = Buffer.from([0x78, 0x01, 0x02, 0x03]);

describe("opusPacketSamples", () => {
  it("reads frame size and count from the TOC byte", () => {
    assert.equal(opusPacketSamples(OPUS_SILENCE_FRAME), 960);
    assert.equal(opusPacketSamples(Buffer.from([0x78])), 960);
    assert.equal(opusPacketSamples(Buffer.from([0x08])), 960);
    assert.equal(opusPacketSamples(Buffer.from([0xf9])), 1920);
    assert.equal(opusPacketSamples(Buffer.from([0xfb, 0x03])), 2880);
    assert.equal(opusPacketSamples(Buffer.alloc(0)), 0);
  });
});

describe("OggOpusWriter", () => {
  it("writes header pages and round-trips packets with cumulative granule positions", () => {
    const writer = new OggOpusWriter({ serial: 7 });
    const big = Buffer.alloc(600, 0x11);
    big[0] = 0x78;
    const packets = [SPEECH, big, ...Array.from({ length: 60 }, () => SPEECH)];
    for (const packet of packets) writer.addPacket(packet);
    assert.equal(writer.durationMs, 62 * 20);

    const pages = parseOgg(writer.finish());
    assert.equal(pages[0]?.flags, 0x02);
    assert.equal(pages[0].packets[0]?.toString("ascii", 0, 8), "OpusHead");
    assert.equal(pages[1]?.packets[0]?.toString("ascii", 0, 8), "OpusTags");
    assert.deepEqual(
      pages.map((page) => page.sequence),
      pages.map((_, index) => index),
    );
    const last = pages.at(-1);
    assert.equal(last?.flags, 0x04);
    assert.equal(last.granule, BigInt(62 * 960));

    const audio = pages.slice(2).flatMap((page) => page.packets);
    assert.deepEqual(audio, packets);
    assert.equal(pages[2]?.granule, BigInt(50 * 960));
  });

  it("reads its own output back, including packets split across segments", () => {
    const writer = new OggOpusWriter({ channels: 1 });
    const big = Buffer.alloc(600, 0x22);
    big[0] = 0x78;
    const packets = [SPEECH, big, SPEECH];
    for (const packet of packets) writer.addPacket(packet);
    const stream = readOggOpus(writer.finish());
    assert.equal(stream.channels, 1);
    assert.deepEqual(stream.packets, packets);
    assert.throws(() => readOggOpus(Buffer.from("not ogg")), OggParseError);
    assert.throws(() => readOggOpus(writer.finish().subarray(0, 40)), OggParseError);
  });

  it("trims to whole packets overlapping the kept range", () => {
    const writer = new OggOpusWriter();
    for (let i = 0; i < 100; i++) writer.addPacket(Buffer.from([0x78, i]));
    const trimmed = trimOggOpus(writer.finish(), 510, 1_000);
    assert.equal(trimmed.durationMs, 500);
    const kept = readOggOpus(trimmed.data).packets;
    assert.deepEqual([kept[0]?.[1], kept.at(-1)?.[1], kept.length], [25, 49, 25]);
  });
});

describe("clip naming", () => {
  it("uses a filesystem-safe UTC timestamp and username-id directory", () => {
    assert.equal(
      clipFileName(Date.UTC(2026, 11, 16, 23, 52, 3, 45)),
      "2026-12-16T23-52-03.045Z.ogg",
    );
    assert.equal(userDirName("jaime.x", "123"), "jaime.x-123");
    assert.equal(userDirName("../evil", "123"), "__evil-123");
    assert.equal(userDirName("", "123"), "123");
  });
});

class FakeReceiver {
  readonly speaking = new EventEmitter();
  readonly streams = new Map<string, PassThrough>();

  subscribe(userId: string): PassThrough {
    const stream = new PassThrough({ objectMode: true });
    this.streams.set(userId, stream);
    return stream;
  }

  async say(userId: string, packets: readonly Buffer[], advance: (ms: number) => void) {
    this.speaking.emit("start", userId);
    const stream = this.streams.get(userId);
    assert.ok(stream);
    for (const packet of packets) {
      advance(20);
      stream.write(packet);
      await tick();
    }
  }
}

async function listClips(root: string): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  let dirs: string[] = [];
  try {
    dirs = await readdir(root);
  } catch {
    return result;
  }
  for (const dir of dirs) result.set(dir, (await readdir(join(root, dir))).sort());
  return result;
}

describe("VoiceRecorder", () => {
  async function setup(options: { maxClipMs?: number; onClip?: (clip: SavedClip) => void } = {}) {
    const root = await mkdtemp(join(tmpdir(), "usher-rec-"));
    let now = Date.UTC(2026, 11, 16, 12, 0, 0);
    const recorder = new VoiceRecorder({
      dir: join(root, "recordings"),
      log: silentLogger,
      isBot: (userId) => userId === "bot",
      username: (userId) => `user${userId}`,
      now: () => now,
      minSpeechMs: 500,
      ...options,
    });
    const receiver = new FakeReceiver();
    recorder.attach(receiver as unknown as ClipReceiver);
    const advance = (ms: number) => {
      now += ms;
    };
    return { root, recorder, receiver, advance };
  }

  it("writes one clip per utterance into a separate directory per user", async () => {
    const saved: SavedClip[] = [];
    const { root, recorder, receiver, advance } = await setup({
      onClip: (clip) => saved.push(clip),
    });
    try {
      const speech = Array.from({ length: 40 }, () => SPEECH);
      await receiver.say("1", speech, advance);
      await receiver.say("2", speech, advance);
      receiver.speaking.emit("start", "bot");
      assert.equal(receiver.streams.has("bot"), false);
      receiver.streams.get("1")?.end();
      receiver.streams.get("2")?.end();
      await tick();

      await receiver.say("1", speech, advance);
      receiver.streams.get("1")?.end();
      await tick();
      await recorder.stop();

      const clips = await listClips(join(root, "recordings"));
      assert.deepEqual([...clips.keys()].sort(), ["user1-1", "user2-2"]);
      assert.equal(clips.get("user1-1")?.length, 2);
      assert.equal(clips.get("user2-2")?.length, 1);
      const [first] = clips.get("user2-2") ?? [];
      assert.ok(first !== undefined);
      assert.match(first, /\.ogg$/);
      const pages = parseOgg(await readFile(join(root, "recordings", "user2-2", first)));
      assert.equal(pages.slice(2).flatMap((page) => page.packets).length, 40);
      assert.deepEqual(saved.map((clip) => [clip.userId, clip.path, clip.durationMs]).sort(), [
        ["1", join("user1-1", clips.get("user1-1")?.[0] ?? ""), 800],
        ["1", join("user1-1", clips.get("user1-1")?.[1] ?? ""), 800],
        ["2", join("user2-2", first), 800],
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("drops clips with too little speech and fills pauses with silence", async () => {
    const { root, recorder, receiver, advance } = await setup();
    try {
      await receiver.say("1", [SPEECH, SPEECH, OPUS_SILENCE_FRAME], advance);
      receiver.streams.get("1")?.end();
      await tick();

      await receiver.say(
        "2",
        Array.from({ length: 20 }, () => SPEECH),
        advance,
      );
      advance(200);
      await receiver.say(
        "2",
        Array.from({ length: 10 }, () => SPEECH),
        advance,
      );
      receiver.streams.get("2")?.end();
      await tick();
      await recorder.stop();

      const clips = await listClips(join(root, "recordings"));
      assert.deepEqual([...clips.keys()], ["user2-2"]);
      const [clip] = clips.get("user2-2") ?? [];
      assert.ok(clip);
      const audio = parseOgg(await readFile(join(root, "recordings", "user2-2", clip)))
        .slice(2)
        .flatMap((page) => page.packets);
      assert.equal(audio.length, 40);
      assert.equal(audio.filter((packet) => packet.equals(OPUS_SILENCE_FRAME)).length, 10);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("splits long speech into clips of at most maxClipMs and saves open clips on stop", async () => {
    const { root, recorder, receiver, advance } = await setup({ maxClipMs: 1_000 });
    try {
      await receiver.say(
        "1",
        Array.from({ length: 125 }, () => SPEECH),
        advance,
      );
      await recorder.stop();
      const clips = await listClips(join(root, "recordings"));
      assert.equal(clips.get("user1-1")?.length, 3);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("soundboard helpers", () => {
  it("lists only audio files and treats a missing directory as empty", async () => {
    const root = await mkdtemp(join(tmpdir(), "usher-sounds-"));
    try {
      await writeFile(join(root, "b.MP3"), "");
      await writeFile(join(root, "a.wav"), "");
      await writeFile(join(root, "notes.txt"), "");
      await writeFile(join(root, ".gitkeep"), "");
      await mkdir(join(root, "dir.mp3"));
      assert.deepEqual(await listSounds(root), [join(root, "a.wav"), join(root, "b.MP3")]);
      assert.deepEqual(await listSounds(join(root, "missing")), []);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("never repeats the previous sound when there is a choice", () => {
    assert.equal(
      pickSound(["a", "b"], "a", () => 0),
      "b",
    );
    assert.equal(
      pickSound(["a", "b"], "b", () => 0.99),
      "a",
    );
    assert.equal(
      pickSound(["a"], "a", () => 0.5),
      "a",
    );
    assert.equal(
      pickSound([], undefined, () => 0.5),
      undefined,
    );
  });

  it("spreads delays across the configured range", () => {
    assert.equal(
      randomDelayMs(300_000, 900_000, () => 0),
      300_000,
    );
    assert.equal(
      randomDelayMs(300_000, 900_000, () => 0.5),
      600_000,
    );
    assert.equal(
      randomDelayMs(300_000, 900_000, () => 0.25),
      450_000,
    );
  });
});

describe("Soundboard", () => {
  it("plays a random sound on each tick only when someone is listening and it is not paused", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const root = await mkdtemp(join(tmpdir(), "usher-sounds-"));
    try {
      await writeFile(join(root, "a.mp3"), "");
      await writeFile(join(root, "b.mp3"), "");
      const played: string[] = [];
      const player = Object.assign(new EventEmitter(), {
        state: { status: AudioPlayerStatus.Idle },
        playable: [{}],
        play: (resource: AudioResource<string>) => {
          played.push(resource.metadata);
        },
        stop: () => true,
      });
      let listening = true;
      let paused = false;
      let minMinutes = 1;
      const soundboard = new Soundboard({
        dir: root,
        log: silentLogger,
        hasListeners: () => listening,
        settings: () => ({ paused, minMinutes, maxMinutes: 30 }),
        player: player as unknown as AudioPlayer,
        createResource: (file) =>
          createAudioResource(Readable.from([]), { inputType: StreamType.Opus, metadata: file }),
        random: () => 0,
      });
      soundboard.start();

      const fire = async (expectPlays: number, ms = 60_000) => {
        t.mock.timers.tick(ms);
        for (let i = 0; i < 1_000 && played.length < expectPlays; i++) await tick();
        for (let i = 0; i < 5; i++) await tick();
      };
      await fire(1);
      paused = true;
      await fire(1);
      paused = false;
      await fire(2);
      listening = false;
      await fire(2);
      listening = true;
      minMinutes = 10;
      await fire(3);
      assert.equal(played.length, 3, "the tick already scheduled keeps its 1 minute delay");
      await fire(4, 9 * 60_000);
      assert.equal(played.length, 3, "the next 10 minute delay has not elapsed");
      minMinutes = 2;
      soundboard.reschedule();
      await fire(4, 2 * 60_000);
      assert.equal(played.length, 4, "reschedule applies the new delay at once");

      assert.equal(soundboard.playNow(join(root, "a.mp3"), false), "playing");
      player.state = { status: AudioPlayerStatus.Playing };
      assert.equal(soundboard.playNow(join(root, "b.mp3"), false), "busy");
      assert.equal(soundboard.playNow(join(root, "b.mp3"), true), "playing");
      player.state = { status: AudioPlayerStatus.Idle };
      player.playable = [];
      assert.equal(soundboard.playNow(join(root, "a.mp3"), true), "disconnected");
      await fire(7, 2 * 60_000);
      soundboard.stop();

      const [a, b] = [join(root, "a.mp3"), join(root, "b.mp3")];
      assert.deepEqual(played, [a, b, a, b, a, b]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("VoiceAnchor onConnection", () => {
  it("reports each new connection once and not when the same connection is reused", () => {
    const client = Object.assign(new EventEmitter(), { user: { id: "bot-1" } });
    const guild = {
      id: "guild-1",
      channels: {
        cache: new Collection([
          [
            "vc-target",
            {
              id: "vc-target",
              type: ChannelType.GuildVoice,
              position: 0,
              joinable: true,
              members: new Collection([["user-2", { user: { bot: false } }]]),
            },
          ],
        ]),
      },
      members: { me: { voice: { channelId: "vc-target" } } },
    };
    const fakeConn = Object.assign(new EventEmitter(), {
      state: { status: "ready" },
      destroy: () => {
        fakeConn.state.status = "destroyed";
      },
    });
    const seen: unknown[] = [];
    const anchor = new VoiceAnchor({
      client: client as unknown as Client<true>,
      guild: guild as unknown as Guild,
      log: silentLogger,
      join: () => fakeConn as unknown as VoiceConnection,
      onConnection: (connection) => seen.push(connection),
    });
    anchor.start();
    client.emit(
      Events.VoiceStateUpdate,
      { guild: { id: "guild-1" }, id: "bot-1", channelId: "vc-target" },
      { guild: { id: "guild-1" }, id: "bot-1", channelId: null },
    );
    anchor.stop();
    assert.deepEqual(seen, [fakeConn]);
  });
});

describe("soundboard settings", () => {
  it("round-trips through the key-value store and falls back to defaults on bad values", () => {
    const values = new Map<string, string>();
    const store = {
      getValue: (key: string) => values.get(key),
      setValue: (key: string, value: string) => {
        values.set(key, value);
      },
    };
    assert.deepEqual(readSoundboardSettings(store), DEFAULT_SOUNDBOARD_SETTINGS);
    saveSoundboardSettings(store, { paused: true, minMinutes: 2, maxMinutes: 3 });
    assert.deepEqual(readSoundboardSettings(store), { paused: true, minMinutes: 2, maxMinutes: 3 });
    assert.throws(() => {
      saveSoundboardSettings(store, { paused: false, minMinutes: 9, maxMinutes: 3 });
    }, RangeError);
    values.set("soundboard:min_minutes", "abc");
    assert.deepEqual(readSoundboardSettings(store), {
      paused: true,
      minMinutes: 5,
      maxMinutes: 15,
    });
  });

  it("only resolves sound files inside the sounds directory", () => {
    assert.equal(soundFilePath("/s", "a/b.mp3"), "/s/a/b.mp3");
    assert.equal(soundFilePath("/s", "../etc/passwd.mp3"), undefined);
    assert.equal(soundFilePath("/s", "notes.txt"), undefined);
    assert.equal(soundFilePath("/s", ".hidden.mp3"), undefined);
  });
});

describe("voice control server", () => {
  it("plays, stops, and reschedules only for callers with the token", async () => {
    const root = await mkdtemp(join(tmpdir(), "usher-control-"));
    await writeFile(join(root, "boom.mp3"), "");
    const calls: string[] = [];
    let result: PlayResult = "playing";
    const server = await startVoiceControl({
      host: "127.0.0.1",
      port: 0,
      token: "control-token-0123456789",
      soundsDir: root,
      log: silentLogger,
      soundboard: {
        playNow: (file, interrupt) => {
          calls.push(`play ${file}${interrupt ? "" : " politely"}`);
          return result;
        },
        stopPlayback: () => calls.push("stop"),
        reschedule: () => calls.push("reschedule"),
      },
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (route: string, body: unknown, token = "control-token-0123456789") =>
      fetch(`${base}${route}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
    try {
      assert.equal(
        (await post("/play", { path: "boom.mp3" }, "wrong-token-0123456789")).status,
        401,
      );
      assert.equal((await post("/play", { path: "boom.mp3" })).status, 200);
      assert.equal((await post("/play", { path: "../boom.mp3" })).status, 404);
      assert.equal((await post("/play", { path: "missing.mp3" })).status, 404);
      result = "busy";
      const busy = await post("/play", { path: "boom.mp3", interrupt: false });
      assert.equal(busy.status, 409);
      assert.match(((await busy.json()) as { error: string }).error, /another sound is playing/);
      result = "disconnected";
      const refused = await post("/play", { path: "boom.mp3" });
      assert.equal(refused.status, 409);
      assert.match(((await refused.json()) as { error: string }).error, /not connected/);
      assert.equal((await post("/stop", {})).status, 200);
      assert.equal((await post("/reschedule", {})).status, 200);
      const boom = join(root, "boom.mp3");
      assert.deepEqual(calls, [
        `play ${boom}`,
        `play ${boom} politely`,
        `play ${boom}`,
        "stop",
        "reschedule",
      ]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await rm(root, { recursive: true, force: true });
    }
  });
});
