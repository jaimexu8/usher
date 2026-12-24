import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { setImmediate as tick } from "node:timers/promises";
import { describe, it } from "node:test";
import OpusScript from "opusscript";
import {
  AudioPlayerStatus,
  StreamType,
  VoiceConnectionStatus,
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
  MusicPlayer,
  type MusicPlayerControl,
  type MusicState,
  type PlayOptions,
  type QueuedTrack,
} from "../src/voice/music.ts";
import { FRAME_BYTES, FRAME_SAMPLES, opusWithLiveGain } from "../src/voice/live-volume.ts";
import { VoiceOutput, type OutputConnection } from "../src/voice/output.ts";
import {
  RECORDING_KEY,
  readRecordingEnabled,
  saveRecordingEnabled,
} from "../src/voice/settings.ts";
import { Soundboard, soundFilePath, type PlayResult } from "../src/voice/soundboard.ts";
import {
  MAX_TRACK_MS,
  Youtube,
  YoutubeAudio,
  YoutubeError,
  lookupFromInfo,
  parseYoutubeLink,
  searchPageFromInfo,
  trimInfo,
  type YoutubeTrack,
} from "../src/voice/youtube.ts";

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
  async function setup(
    options: { maxClipMs?: number; enabled?: boolean; onClip?: (clip: SavedClip) => void } = {},
  ) {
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

  it("records nothing while turned off and picks up again when turned back on", async () => {
    const saved: SavedClip[] = [];
    const { root, recorder, receiver, advance } = await setup({
      enabled: false,
      onClip: (clip) => saved.push(clip),
    });
    try {
      const speech = Array.from({ length: 40 }, () => SPEECH);
      receiver.speaking.emit("start", "1");
      assert.equal(receiver.streams.has("1"), false, "no audio is subscribed while off");

      recorder.setEnabled(true);
      await receiver.say("1", speech, advance);
      recorder.setEnabled(false);
      assert.equal(receiver.streams.get("1")?.destroyed, true, "turning off ends open clips");
      receiver.streams.delete("1");
      receiver.speaking.emit("start", "1");
      assert.equal(receiver.streams.has("1"), false);
      await recorder.stop();

      assert.equal(saved.length, 1, "speech before turning off is kept");
      assert.equal((await listClips(join(root, "recordings"))).get("user1-1")?.length, 1);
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

class FakePlayer extends EventEmitter {
  state: { status: AudioPlayerStatus; resource?: AudioResource } = {
    status: AudioPlayerStatus.Idle,
  };
  readonly played: unknown[] = [];

  #set(next: FakePlayer["state"]): void {
    const old = this.state;
    this.state = next;
    this.emit("stateChange", old, next);
  }

  play(resource: AudioResource): void {
    this.played.push(resource.metadata);
    this.#set({ status: AudioPlayerStatus.Playing, resource });
  }

  advance(playbackDuration: number): void {
    if (this.state.resource !== undefined) this.state.resource.playbackDuration = playbackDuration;
  }

  end(playbackDuration: number): void {
    this.advance(playbackDuration);
    this.#set({ status: AudioPlayerStatus.Idle });
  }

  stop(): boolean {
    if (this.state.status === AudioPlayerStatus.Idle) return false;
    this.#set({ status: AudioPlayerStatus.Idle });
    return true;
  }

  pause(): boolean {
    if (this.state.status !== AudioPlayerStatus.Playing) return false;
    this.#set({ ...this.state, status: AudioPlayerStatus.Paused });
    return true;
  }

  unpause(): boolean {
    if (this.state.status !== AudioPlayerStatus.Paused) return false;
    this.#set({ ...this.state, status: AudioPlayerStatus.Playing });
    return true;
  }
}

function fakeConnection(status: VoiceConnectionStatus = VoiceConnectionStatus.Ready) {
  const subscribed: unknown[] = [];
  const connection = {
    state: { status },
    subscribe: (player: unknown) => {
      subscribed.push(player);
      return undefined;
    },
  };
  return {
    connection: connection as unknown as OutputConnection & { state: { status: string } },
    subscribed,
  };
}

const resourceFor = (metadata: unknown) =>
  createAudioResource(Readable.from([]), { inputType: StreamType.Opus, metadata });

describe("VoiceOutput and Soundboard", () => {
  it("gives a sound the connection while it plays and hands it back to music after", () => {
    const sound = new FakePlayer();
    const music = new FakePlayer();
    const output = new VoiceOutput({
      sound: sound as unknown as AudioPlayer,
      music: music as unknown as AudioPlayer,
    });
    const soundboard = new Soundboard({
      output,
      log: silentLogger,
      createResource: (file) => resourceFor(file),
    });
    assert.equal(soundboard.playNow("a.mp3", true), "disconnected", "no connection yet");

    const { connection, subscribed } = fakeConnection();
    output.attach(connection);
    assert.deepEqual(subscribed, [music]);

    assert.equal(soundboard.playNow("a.mp3", false), "playing");
    assert.deepEqual(subscribed, [music, sound]);
    assert.equal(soundboard.playNow("b.mp3", false), "busy");
    assert.equal(soundboard.playNow("b.mp3", true), "playing");
    sound.end(500);
    assert.equal(subscribed.at(-1), music);
    assert.deepEqual(sound.played, ["a.mp3", "b.mp3"]);

    connection.state.status = VoiceConnectionStatus.Signalling;
    assert.equal(output.connected(), true);
    assert.equal(
      soundboard.playNow("a.mp3", true),
      "disconnected",
      "sounds need a ready connection",
    );
    connection.state.status = VoiceConnectionStatus.Destroyed;
    assert.equal(output.connected(), false);
  });
});

describe("MusicPlayer", () => {
  const track = (id: string, durationMs = 200_000): YoutubeTrack => ({
    id: id.padEnd(11, "x"),
    title: id,
    channel: null,
    durationMs,
  });
  const alice = { id: "1", username: "alice" };
  const bob = { id: "2", username: "bob" };

  function setup(random = () => 0) {
    const player = new FakePlayer();
    let connected = true;
    const starts: (PlayOptions & { title: string })[] = [];
    const prepared: string[] = [];
    const music = new MusicPlayer({
      player: player as unknown as AudioPlayer,
      createResource: (queued, options) => {
        starts.push({ title: queued.title, ...options });
        return createAudioResource(Readable.from([]), {
          inputType: StreamType.Opus,
          metadata: queued,
        });
      },
      isConnected: () => connected,
      prepare: (id) => prepared.push(id.replace(/x+$/, "")),
      random,
      firstVersion: 1,
      log: silentLogger,
    });
    const titles = () => player.played.map((queued) => (queued as QueuedTrack).title);
    const queue = () => music.state().queue.map((queued) => queued.title);
    const setConnected = (value: boolean) => {
      connected = value;
    };
    return { player, music, titles, queue, starts, prepared, setConnected };
  }

  it("plays the queue in order, skips, removes, moves, and clears", () => {
    const { player, music, titles } = setup();
    const [a] = music.enqueue([track("a")], alice);
    const [b, c, d] = music.enqueue([track("b"), track("c"), track("d")], bob);
    assert.ok(a && b && c && d);
    assert.deepEqual(titles(), ["a"]);
    assert.equal(music.state().current?.queueId, a.queueId);
    assert.deepEqual(
      music.state().queue.map((queued) => queued.title),
      ["b", "c", "d"],
    );

    assert.equal(music.move(d.queueId, 0), true);
    assert.equal(music.remove(c.queueId)?.title, "c");
    assert.equal(music.remove(c.queueId), undefined);
    assert.equal(music.remove(a.queueId)?.title, "a", "removing the current track skips it");
    assert.deepEqual(titles(), ["a", "d"]);
    player.end(200_000);
    assert.deepEqual(titles(), ["a", "d", "b"]);
    assert.equal(music.state().current?.requestedBy.username, "bob");
    assert.deepEqual(
      music.state().history.map((queued) => queued.title),
      ["d", "a"],
    );

    music.enqueue([track("e"), track("f")], alice);
    assert.equal(music.clear(), 2);
    player.end(200_000);
    assert.equal(music.state().current, null);
  });

  it("holds the next track while paused and pauses music that resumes during a pause", () => {
    const { player, music, titles } = setup();
    music.enqueue([track("a"), track("b")], alice);
    music.setPaused(true);
    assert.equal(player.state.status, AudioPlayerStatus.Paused);
    assert.equal(music.state().paused, true);
    player.end(200_000);
    assert.deepEqual(titles(), ["a"], "nothing new starts while paused");
    music.setPaused(false);
    assert.deepEqual(titles(), ["a", "b"]);
    music.setPaused(true);
    music.setPaused(false);
    assert.equal(player.state.status, AudioPlayerStatus.Playing);
  });

  it("waits for a connection and replays a track cut short while disconnected", () => {
    const { player, music, titles, setConnected } = setup();
    setConnected(false);
    music.enqueue([track("a"), track("b")], alice);
    assert.deepEqual(titles(), []);
    setConnected(true);
    music.wake();
    assert.deepEqual(titles(), ["a"]);
    setConnected(false);
    player.end(30_000);
    assert.equal(music.state().current, null);
    assert.deepEqual(
      music.state().queue.map((queued) => queued.title),
      ["a", "b"],
    );
    setConnected(true);
    music.wake();
    assert.deepEqual(titles(), ["a", "a"]);
    player.end(200_000);
    assert.deepEqual(titles(), ["a", "a", "b"]);
  });

  it("loops the queue or one song, and never loops a song that failed to play", () => {
    const { player, music, titles, queue } = setup();
    music.enqueue([track("a"), track("b")], alice);
    music.setLoop("queue");
    player.end(200_000);
    assert.deepEqual(queue(), ["a"], "a finished song goes to the back");
    music.setLoop("track");
    player.end(200_000);
    player.end(200_000);
    assert.deepEqual(titles(), ["a", "b", "b", "b"]);
    const [b] = music.state().history;
    assert.equal(b?.title, "a", "replays of one song are not added to history again");
    music.remove(music.state().current?.queueId ?? 0);
    assert.deepEqual(titles(), ["a", "b", "b", "b", "a"], "skipping moves on even when looping");
    music.setLoop("queue");
    player.end(0);
    assert.deepEqual(queue(), [], "a failed song leaves the loop");
    assert.equal(music.state().current, null);
  });

  it("shuffles the queue, keeps shuffling new songs in, and restores the order", () => {
    let roll = 0;
    const rolls = [0.9, 0.1, 0.5, 0];
    const { music, queue } = setup(() => rolls[roll++ % rolls.length] ?? 0);
    music.enqueue([track("a"), track("b"), track("c"), track("d"), track("e")], alice);
    music.setShuffle(true);
    assert.equal(music.state().shuffle, true);
    assert.notDeepEqual(queue(), ["b", "c", "d", "e"]);
    assert.deepEqual([...queue()].sort(), ["b", "c", "d", "e"]);
    music.enqueue([track("f")], bob);
    assert.equal(queue().length, 5);
    music.setShuffle(false);
    assert.deepEqual(queue(), ["b", "c", "d", "e", "f"]);
  });

  it("never shuffles a looped song back in as the very next one", () => {
    const { music, titles } = setup(() => 0);
    music.enqueue([track("a"), track("b"), track("c")], alice);
    music.setShuffle(true);
    music.setLoop("queue");
    const first = music.state().current;
    music.remove(first?.queueId ?? 0);
    assert.notEqual(titles().at(-1), first?.title);
    assert.equal(music.state().queue[0]?.title, first?.title, "it comes right after the next one");
  });

  it("seeks by restarting the song and changes volume live without restarting", () => {
    const { player, music, starts } = setup();
    assert.throws(() => {
      music.seek(1_000);
    }, /nothing is playing/);
    music.enqueue([track("a", 60_000)], alice);
    music.seek(30_000);
    player.advance(5_000);
    assert.equal(music.state().current?.positionMs, 35_000);
    const gain = () => starts.at(-1)?.gain() ?? Number.NaN;
    assert.equal(gain(), 1);
    music.setVolume(40);
    assert.equal(music.state().volume, 40);
    assert.ok(Math.abs(gain() - 0.4 ** 1.660964) < 1e-9, "the playing stream gets quieter at once");
    music.seek(999_999);
    assert.deepEqual(
      starts.map(({ startMs }) => startMs),
      [0, 30_000, 59_000],
      "a volume change does not restart the song",
    );
    assert.ok(Math.abs(gain() - 0.4 ** 1.660964) < 1e-9, "a restarted song keeps the volume");
    player.end(1_000);
    assert.equal(music.state().current, null, "a restarted song still ends normally");
    assert.equal(music.state().history[0]?.title, "a");
  });

  it("goes back to the last song, or restarts the current one after five seconds", () => {
    const { player, music, titles, queue } = setup();
    assert.throws(() => music.previous(), /nothing has played yet/);
    music.enqueue([track("a"), track("b")], alice);
    assert.equal(music.previous(), "restarted", "with no history it restarts");
    player.end(200_000);
    player.advance(6_000);
    assert.equal(music.previous(), "restarted");
    assert.equal(music.previous(), "previous");
    assert.deepEqual(titles(), ["a", "a", "b", "b", "a"]);
    assert.deepEqual(queue(), ["b"], "the interrupted song is up next");
    player.end(200_000);
    music.setPaused(true);
    assert.equal(music.previous(), "previous");
    assert.equal(music.state().current, null, "nothing starts while paused");
    assert.deepEqual(queue(), ["a", "b"]);
  });

  it("bumps the version on each change and wakes anyone waiting for it", async () => {
    const { music, prepared } = setup();
    const first = music.state().version;
    let woke = false;
    const waiting = music.changed(first, AbortSignal.timeout(5_000)).then(() => {
      woke = true;
    });
    await tick();
    assert.equal(woke, false);
    music.enqueue([track("a"), track("b")], alice);
    await waiting;
    assert.ok(music.state().version > first);
    await music.changed(first, AbortSignal.timeout(5_000));
    const aborted = new AbortController();
    const cancelled = music.changed(music.state().version, aborted.signal);
    aborted.abort();
    await cancelled;
    assert.equal(prepared.at(-1), "b", "the next song is fetched ahead of time");
    music.setLoop("track");
    assert.equal(prepared.at(-1), "a");
  });

  it("refuses tracks once the queue is full", () => {
    const { music } = setup();
    const many = Array.from({ length: 250 }, (_, i) => track(`t${i}`));
    assert.equal(music.enqueue(many, alice).length, 200);
    assert.equal(music.state().queue.length, 199, "the first one is playing");
    assert.equal(music.enqueue([track("one more")], alice).length, 1);
    assert.throws(() => music.enqueue([track("late")], alice), /queue is full/);
  });
});

describe("YouTube lookups", () => {
  it("accepts only YouTube video and playlist links", () => {
    const video = { kind: "video", id: "dQw4w9WgXcQ" };
    assert.deepEqual(parseYoutubeLink("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=4"), video);
    assert.deepEqual(
      parseYoutubeLink("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RDdQw4w9WgXcQ"),
      video,
    );
    assert.deepEqual(parseYoutubeLink("https://youtu.be/dQw4w9WgXcQ?si=x"), video);
    assert.deepEqual(parseYoutubeLink("https://m.youtube.com/shorts/dQw4w9WgXcQ"), video);
    assert.deepEqual(parseYoutubeLink("https://music.youtube.com/watch?v=dQw4w9WgXcQ"), video);
    assert.deepEqual(
      parseYoutubeLink("https://www.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI"),
      { kind: "playlist", list: "PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI" },
    );
    for (const bad of [
      "never gonna give you up",
      "https://evil.example/watch?v=dQw4w9WgXcQ",
      "https://www.youtube.com/watch?v=short",
      "file:///etc/passwd",
      "https://www.youtube.com/@channel",
    ]) {
      assert.equal(parseYoutubeLink(bad), undefined, bad);
    }
  });

  it("reads videos and playlists from yt-dlp and skips live and overlong ones", () => {
    const entry = (id: string, duration: unknown, extra: Record<string, unknown> = {}) => ({
      id: id.padEnd(11, "x"),
      title: ` ${id} `,
      duration,
      channel: "chan",
      ...extra,
    });
    assert.deepEqual(lookupFromInfo(entry("solo", 213)), {
      tracks: [{ id: "soloxxxxxxx", title: "solo", channel: "chan", durationMs: 213_000 }],
      skipped: 0,
    });
    const lookup = lookupFromInfo({
      _type: "playlist",
      entries: [
        entry("ok", 60),
        entry("long", MAX_TRACK_MS / 1000 + 1),
        entry("live", null, { live_status: "is_live" }),
        entry("unknown", null),
        { id: "../../etc", title: "bad", duration: 10 },
      ],
    });
    assert.deepEqual(
      lookup.tracks.map((t) => t.title),
      ["ok"],
    );
    assert.equal(lookup.skipped, 3);
  });

  it("pages through search results with details and marks ones that can't be queued", async () => {
    const entry = (id: string, extra: Record<string, unknown> = {}) => ({
      id: id.padEnd(11, "x"),
      title: id,
      duration: 200,
      channel: "chan",
      channel_is_verified: true,
      view_count: 1_234_567,
      description: ` ${"word ".repeat(100)}`,
      ...extra,
    });
    const page = searchPageFromInfo(
      {
        entries: [
          entry("ok"),
          entry("live", { duration: null, live_status: "is_live" }),
          entry("long", { duration: MAX_TRACK_MS / 1000 + 1 }),
          entry("odd", { duration: null, view_count: "many", channel_is_verified: "yes" }),
          { id: "../etc", title: "bad" },
        ],
      },
      1,
    );
    assert.deepEqual(
      page.results.map((result) => [result.title, result.blocked]),
      [
        ["ok", null],
        ["live", "live"],
        ["long", "long"],
        ["odd", "unknown"],
      ],
    );
    const [ok, , , odd] = page.results;
    assert.deepEqual([ok?.views, ok?.verified, ok?.durationMs], [1_234_567, true, 200_000]);
    assert.equal(ok?.description?.length, 200);
    assert.deepEqual([odd?.views, odd?.verified], [null, false]);
    assert.equal(page.nextPage, null, "a short page is the last one");
    const full = { entries: Array.from({ length: 20 }, (_, i) => entry(`v${i}`)) };
    assert.equal(searchPageFromInfo(full, 1).nextPage, 2);
    assert.equal(searchPageFromInfo(full, 5).nextPage, null, "five pages at most");

    const calls: string[][] = [];
    const youtube = new Youtube({
      log: silentLogger,
      run: (args) => {
        calls.push([...args]);
        return Promise.resolve(JSON.stringify(full));
      },
    });
    assert.equal((await youtube.search("lofi", 3)).nextPage, 4);
    assert.deepEqual(calls[0], [
      "--flat-playlist",
      "-J",
      "--playlist-items",
      "41:60",
      "ytsearch60:lofi",
    ]);
    await youtube.resolve("https://youtu.be/v7xxxxxxxxx");
    assert.equal(calls.length, 1, "playable search results can be added without a lookup");
  });

  it("searches and resolves with fixed yt-dlp arguments and reports failures", async () => {
    const calls: string[][] = [];
    let output = JSON.stringify({ entries: [{ id: "searchedxxx", title: "Rick", duration: 213 }] });
    let now = 0;
    const youtube = new Youtube({
      log: silentLogger,
      now: () => now,
      run: (args) => {
        calls.push([...args]);
        return output === "fail" ? Promise.reject(new Error("HTTP 429")) : Promise.resolve(output);
      },
    });
    assert.equal((await youtube.search("  rick\nastley ")).results.length, 1);
    assert.deepEqual(calls[0], ["--flat-playlist", "-J", "ytsearch20:rick astley"]);
    assert.deepEqual(
      (await youtube.resolve("https://youtu.be/searchedxxx")).tracks.map((t) => t.title),
      ["Rick"],
    );
    assert.equal(calls.length, 1, "a search result is queued without asking yt-dlp again");
    now = 2 * 60 * 60_000;
    output = JSON.stringify({ id: "dQw4w9WgXcQ", title: "Rick", duration: 213 });
    await youtube.resolve("https://youtu.be/dQw4w9WgXcQ");
    assert.deepEqual(calls[1], [
      "--flat-playlist",
      "-J",
      "--no-playlist",
      "--",
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    ]);
    await youtube.resolve(
      "https://www.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI",
    );
    assert.deepEqual(calls[2]?.slice(2, 4), ["--playlist-items", "1:50"]);
    await youtube.resolve("https://youtu.be/dQw4w9WgXcQ");
    assert.equal(calls.length, 3, "a resolved video is remembered too");

    const rejects = async (run: Promise<unknown>, status: number, message: RegExp) => {
      await assert.rejects(run, (error: unknown) => {
        assert.ok(error instanceof YoutubeError);
        assert.equal(error.status, status);
        assert.match(error.message, message);
        return true;
      });
    };
    await rejects(youtube.resolve("not a link"), 400, /not a YouTube/);
    await rejects(youtube.search("   "), 400, /type something/);
    await rejects(youtube.search("rick", 6), 400, /page must be/);
    output = JSON.stringify({
      id: "livexxxxxxx",
      title: "Live",
      duration: null,
      live_status: "is_live",
    });
    await rejects(youtube.resolve("https://youtu.be/livexxxxxxx"), 422, /live streams/);
    output = "fail";
    await rejects(youtube.search("rick"), 502, /could not search/);
    output = "<html>";
    await rejects(youtube.search("rick"), 502, /could not search/);
    assert.equal(calls.length, 6, "an empty search or a bad page never runs yt-dlp");
  });
});

describe("live music volume", () => {
  const sine = (frames: number) => {
    const pcm = Buffer.alloc(frames * FRAME_BYTES);
    for (let i = 0; i < frames * FRAME_SAMPLES; i += 1) {
      const value = Math.round(10_000 * Math.sin((2 * Math.PI * 440 * i) / 48_000));
      pcm.writeInt16LE(value, i * 4);
      pcm.writeInt16LE(value, i * 4 + 2);
    }
    return pcm;
  };
  const loudness = (decoder: OpusScript, packet: Buffer) => {
    const pcm = decoder.decode(packet);
    let sum = 0;
    for (let i = 0; i < pcm.length; i += 2) sum += pcm.readInt16LE(i) ** 2;
    return Math.sqrt(sum / (pcm.length / 2));
  };

  it("applies a volume change to the very next packets, not to buffered audio", () => {
    let gain = 1;
    const source = new PassThrough({ highWaterMark: 1 << 20 });
    source.end(sine(200));
    const opus = opusWithLiveGain(source, () => gain);
    const decoder = new OpusScript(48_000, 2, OpusScript.Application.AUDIO);
    const levels: number[] = [];
    try {
      for (let i = 0; i < 40; i += 1) {
        if (i === 30) gain = 0.1;
        const packet = opus.read() as Buffer | null;
        assert.ok(packet !== null, `packet ${i}`);
        levels.push(loudness(decoder, packet));
      }
      const before = levels[29] ?? 0;
      assert.ok(before > 5_000, `full volume first (${before})`);
      assert.ok((levels[31] ?? Infinity) < before * 0.2, `quiet one packet later (${levels[31]})`);
      assert.ok((levels[39] ?? Infinity) < before * 0.15);
    } finally {
      decoder.delete();
      opus.destroy();
    }
  });

  it("pads the last partial frame, ends with the source, and stops the source when destroyed", async () => {
    const partial = new PassThrough();
    partial.end(Buffer.concat([sine(2), Buffer.alloc(100)]));
    const opus = opusWithLiveGain(partial, () => 1);
    assert.equal((await opus.toArray()).length, 3);
    const source = new PassThrough();
    const early = opusWithLiveGain(source, () => 1);
    early.destroy();
    await tick();
    assert.equal(source.destroyed, true);
  });
});

describe("YoutubeAudio", () => {
  const info = (id: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      id,
      format_id: "251",
      formats: [
        { format_id: "140", url: "https://example.invalid/140" },
        { format_id: "251", url: "https://example.invalid/251" },
      ],
      thumbnails: [{ url: "https://example.invalid/t.jpg" }],
      subtitles: {},
      ...extra,
    });

  it("keeps only the chosen format and refuses info for another video", () => {
    const trimmed = JSON.parse(trimInfo(info("dQw4w9WgXcQ"), "dQw4w9WgXcQ") ?? "{}") as Record<
      string,
      unknown
    >;
    assert.deepEqual(trimmed.formats, [{ format_id: "251", url: "https://example.invalid/251" }]);
    assert.equal(trimmed.thumbnails, undefined);
    assert.equal(trimmed.subtitles, undefined);
    assert.equal(trimInfo(info("dQw4w9WgXcQ"), "otherxxxxxx"), undefined);
    assert.equal(trimInfo(info("dQw4w9WgXcQ", { format_id: "999" }), "dQw4w9WgXcQ"), undefined);
    assert.equal(trimInfo("<html>", "dQw4w9WgXcQ"), undefined);
  });

  it("reads the next song once ahead of time and streams it without asking again", async () => {
    const runs: string[][] = [];
    const downloads: string[] = [];
    let now = 0;
    const audio = new YoutubeAudio({
      log: silentLogger,
      now: () => now,
      run: (args) => {
        runs.push([...args]);
        const id = args.at(-1)?.split("v=")[1] ?? "";
        return id === "brokenxxxxx"
          ? Promise.reject(new Error("Video unavailable"))
          : Promise.resolve(info(id));
      },
      download: (prepared, id) => {
        const { formats } = JSON.parse(prepared) as { formats: unknown[] };
        downloads.push(`${id} ${String(formats.length)}`);
        return Readable.from([Buffer.from(id)]);
      },
    });
    const read = async (stream: Readable) => Buffer.concat(await stream.toArray()).toString();

    audio.prepare("aaaaaaaaaaa");
    audio.prepare("aaaaaaaaaaa");
    assert.equal(await read(audio.stream("aaaaaaaaaaa")), "aaaaaaaaaaa");
    assert.deepEqual(runs, [
      [
        "-J",
        "-f",
        "bestaudio/best",
        "--no-playlist",
        "--",
        "https://www.youtube.com/watch?v=aaaaaaaaaaa",
      ],
    ]);
    assert.deepEqual(downloads, ["aaaaaaaaaaa 1"], "playback reuses the prepared info");

    assert.equal(await read(audio.stream("bbbbbbbbbbb")), "bbbbbbbbbbb");
    assert.equal(runs.length, 2, "an unprepared song is read when it starts");

    audio.prepare("brokenxxxxx");
    await tick();
    await assert.rejects(audio.stream("brokenxxxxx").toArray(), /could not read video/);
    assert.equal(runs.length, 4, "a failed read is not remembered");

    now = 2 * 60 * 60_000;
    await read(audio.stream("aaaaaaaaaaa"));
    assert.equal(runs.length, 5, "stale info is read again");
    assert.throws(() => audio.stream("../etc"), /invalid video id/);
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

describe("voice settings", () => {
  it("keeps recording off until it is turned on and round-trips the toggle", () => {
    const values = new Map<string, string>();
    const store = {
      getValue: (key: string) => values.get(key),
      setValue: (key: string, value: string) => {
        values.set(key, value);
      },
    };
    assert.equal(readRecordingEnabled(store), false);
    saveRecordingEnabled(store, true);
    assert.equal(values.get(RECORDING_KEY), "1");
    assert.equal(readRecordingEnabled(store), true);
    saveRecordingEnabled(store, false);
    assert.equal(readRecordingEnabled(store), false);
  });

  it("only resolves sound files inside the sounds directory", () => {
    assert.equal(soundFilePath("/s", "a/b.mp3"), "/s/a/b.mp3");
    assert.equal(soundFilePath("/s", "../etc/passwd.mp3"), undefined);
    assert.equal(soundFilePath("/s", "notes.txt"), undefined);
    assert.equal(soundFilePath("/s", ".hidden.mp3"), undefined);
  });
});

describe("voice control server", () => {
  it("plays sounds, applies settings, and drives the music queue only for callers with the token", async () => {
    const root = await mkdtemp(join(tmpdir(), "usher-control-"));
    await writeFile(join(root, "boom.mp3"), "");
    const calls: string[] = [];
    let result: PlayResult = "playing";
    const queued: QueuedTrack = {
      id: "dQw4w9WgXcQ",
      title: "Rick",
      channel: null,
      durationMs: 213_000,
      queueId: 7,
      requestedBy: { id: "200000000000000002", username: "gjp" },
    };
    let version = 5;
    let wake: (() => void) | undefined;
    const music: MusicPlayerControl = {
      state: (): MusicState => ({
        version,
        current: { ...queued, positionMs: 1_000, status: "playing" },
        paused: false,
        loop: "off",
        shuffle: false,
        volume: 100,
        queue: [],
        history: [],
      }),
      changed: (after, signal) =>
        after !== version
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              let woken = false;
              wake = () => {
                woken = true;
                resolve();
              };
              signal.addEventListener("abort", () => {
                if (!woken) calls.push("wait aborted");
                resolve();
              });
            }),
      enqueue: (tracks, requestedBy) => {
        calls.push(`queue ${tracks.length} for ${requestedBy.username}`);
        return tracks.map((track, i) => ({ ...track, queueId: i + 1, requestedBy }));
      },
      remove: (queueId) => {
        calls.push(`remove ${queueId}`);
        return queueId === 7 ? queued : undefined;
      },
      setPaused: (paused) => calls.push(`paused ${String(paused)}`),
      clear: () => {
        calls.push("clear");
        return 3;
      },
      move: (queueId, index) => {
        calls.push(`move ${queueId} to ${index}`);
        return queueId === 7;
      },
      setLoop: (mode) => calls.push(`loop ${mode}`),
      setShuffle: (shuffle) => calls.push(`shuffle ${String(shuffle)}`),
      setVolume: (volume) => calls.push(`volume ${volume}`),
      seek: (positionMs) => calls.push(`seek ${positionMs}`),
      previous: () => {
        calls.push("previous");
        return "previous";
      },
    };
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
      },
      music,
      applySettings: () => calls.push("settings"),
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (route: string, body: unknown, token = "control-token-0123456789") =>
      fetch(`${base}${route}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
    const track = { id: "dQw4w9WgXcQ", title: "Rick", channel: "Rick Astley", durationMs: 213_000 };
    const requestedBy = { id: "200000000000000002", username: "gjp" };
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
      assert.equal((await post("/settings", {})).status, 200);

      const state = await fetch(`${base}/music`, {
        headers: { authorization: "Bearer control-token-0123456789" },
      });
      assert.equal(
        ((await state.json()) as { current: { positionMs: number } }).current.positionMs,
        1_000,
      );
      assert.equal((await fetch(`${base}/music`)).status, 401);
      const added = await post("/music/queue", { tracks: [track, track], requestedBy });
      assert.equal(((await added.json()) as { queued: unknown[] }).queued.length, 2);
      for (const bad of [
        { tracks: [{ ...track, id: "../x" }], requestedBy },
        { tracks: [{ ...track, durationMs: 16 * 60_000 }], requestedBy },
        { tracks: [], requestedBy },
        { tracks: [track], requestedBy: { id: "x", username: "gjp" } },
      ]) {
        assert.equal((await post("/music/queue", bad)).status, 400, JSON.stringify(bad));
      }
      assert.equal((await post("/music/remove", { queueId: 7 })).status, 200);
      assert.equal((await post("/music/remove", { queueId: 8 })).status, 404);
      assert.equal((await post("/music/remove", { queueId: "7" })).status, 400);
      assert.equal((await post("/music/pause", { paused: true })).status, 200);
      assert.equal((await post("/music/pause", { paused: "yes" })).status, 400);
      assert.equal(
        ((await (await post("/music/clear", {})).json()) as { cleared: number }).cleared,
        3,
      );
      assert.equal((await post("/music/move", { queueId: 7, index: 0 })).status, 200);
      assert.equal((await post("/music/move", { queueId: 9, index: 0 })).status, 404);
      assert.equal((await post("/music/loop", { mode: "track" })).status, 200);
      assert.equal((await post("/music/loop", { mode: "forever" })).status, 400);
      assert.equal((await post("/music/shuffle", { shuffle: true })).status, 200);
      assert.equal((await post("/music/volume", { volume: 40 })).status, 200);
      assert.equal((await post("/music/volume", { volume: 101 })).status, 400);
      assert.equal((await post("/music/seek", { positionMs: 30_000 })).status, 200);
      assert.equal((await post("/music/seek", { positionMs: -1 })).status, 400);
      const back = await post("/music/previous", {});
      assert.equal(((await back.json()) as { done: string }).done, "previous");

      const auth = { authorization: "Bearer control-token-0123456789" };
      const stale = await fetch(`${base}/music?after=4`, { headers: auth });
      assert.equal(((await stale.json()) as MusicState).version, 5, "an old version answers now");
      const waiting = fetch(`${base}/music?after=5`, { headers: auth });
      await new Promise((resolve) => setTimeout(resolve, 50));
      version = 6;
      wake?.();
      assert.equal(((await (await waiting).json()) as MusicState).version, 6);
      const leaving = new AbortController();
      const left = fetch(`${base}/music?after=6`, { headers: auth, signal: leaving.signal });
      await new Promise((resolve) => setTimeout(resolve, 50));
      leaving.abort();
      await assert.rejects(left);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal((await fetch(`${base}/music?after=x`, { headers: auth })).status, 400);

      const boom = join(root, "boom.mp3");
      assert.deepEqual(calls, [
        `play ${boom}`,
        `play ${boom} politely`,
        `play ${boom}`,
        "stop",
        "settings",
        "queue 2 for gjp",
        "remove 7",
        "remove 8",
        "paused true",
        "clear",
        "move 7 to 0",
        "move 9 to 0",
        "loop track",
        "shuffle true",
        "volume 40",
        "seek 30000",
        "previous",
        "wait aborted",
      ]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await rm(root, { recursive: true, force: true });
    }
  });
});
