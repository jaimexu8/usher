import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { silentLogger } from "../src/log.ts";
import { LEVELING_CONFIG, totalXpForLevel } from "../src/leveling/config.ts";
import { LevelingStore } from "../src/leveling/store.ts";
import { Allowance, type MemberStatus } from "../src/web/allowance.ts";
import { LoginLimiter, Sessions, readCookie, stateMatches } from "../src/web/auth.ts";
import { OAuthError, type SignIn } from "../src/web/discord-oauth.ts";
import { UsageLedger } from "../src/web/usage-ledger.ts";
import { levelsFromSamples } from "../src/web/peaks.ts";
import { createWebServer, parseRange } from "../src/web/server.ts";
import { SoundLibrary, cleanFileName, resolveInside } from "../src/web/sounds.ts";
import { cleanTranscript, soundBaseName, transcriptPreview } from "../src/voice/naming.ts";
import { OPUS_SILENCE_FRAME, OggOpusWriter, readOggOpus } from "../src/voice/ogg-opus.ts";
import type { MusicState, QueuedTrack } from "../src/voice/music.ts";
import { RECORDING_KEY } from "../src/voice/settings.ts";
import {
  YoutubeError,
  type Lookup,
  type SearchPage,
  type YoutubeTrack,
} from "../src/voice/youtube.ts";
import {
  VoiceControlClient,
  VoiceControlError,
  type VoiceControl,
} from "../src/web/voice-control.ts";
import { VoiceClipStore, type NewVoiceClip } from "../src/voice/store.ts";
import { ClipUnreadableError, Transcriber, speechRange } from "../src/voice/transcriber.ts";
import {
  AudioEditor,
  deepFilterArgs,
  encodeArgs,
  speechInputArgs,
  parseEditSpec,
  type EditSpec,
} from "../src/web/edit.ts";

const TZ = "America/New_York";
const SECRET = "client-secret-0123456789abcdef";
const OWNER_ID = "100000000000000001";
const MEMBER_ID = "200000000000000002";
const TOP_ID = "300000000000000003";

const newClip = (path: string, overrides: Partial<NewVoiceClip> = {}): NewVoiceClip => ({
  userId: "1",
  username: "u",
  avatarUrl: undefined,
  path,
  startedAtMs: 0,
  durationMs: 1000,
  ...overrides,
});

function publishClip(store: VoiceClipStore, clip: NewVoiceClip, transcript?: string): number {
  return store.publish(store.queueClip(clip, 0), {
    path: clip.path,
    durationMs: clip.durationMs,
    transcript,
    status: "done",
  });
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(condition(), "condition not met in time");
}

function silentOgg(seconds: number): Buffer {
  const writer = new OggOpusWriter();
  for (let i = 0; i < seconds * 50; i++) writer.addPacket(OPUS_SILENCE_FRAME);
  return writer.finish();
}

describe("sound naming", () => {
  it("formats username, dd-mm-yy time, and a short transcript", () => {
    const at = Date.UTC(2026, 11, 17, 4, 52);
    assert.equal(
      soundBaseName("jaime", at, "so I was thinking we should go to the store later tonight", TZ),
      "jaime - 16-12-26 23.52 - so I was thinking we should go to the...",
    );
    assert.equal(soundBaseName("jaime", at, "hey!", TZ), "jaime - 16-12-26 23.52 - hey");
    assert.equal(soundBaseName("jaime", at, undefined, TZ), "jaime - 16-12-26 23.52");
    assert.equal(soundBaseName("jaime", at, "", TZ), "jaime - 16-12-26 23.52");
    assert.equal(soundBaseName("a/b", at, "50/50 odds", TZ), "a_b - 16-12-26 23.52 - 50 50 odds");
    assert.equal(soundBaseName(".scrub", at, undefined, TZ), "_scrub - 16-12-26 23.52");
  });

  it("cleans whisper markers and previews long text at a word boundary", () => {
    assert.equal(cleanTranscript(" [BLANK_AUDIO] "), "");
    assert.equal(cleanTranscript(" ... "), "");
    assert.equal(cleanTranscript(" . [Music]"), "");
    assert.equal(cleanTranscript(" Hello [Music] there.\n"), "Hello there.");
    assert.equal(transcriptPreview("a".repeat(60)), `${"a".repeat(40)}...`);
  });
});

describe("audio levels", () => {
  it("maps RMS per bucket onto 0-100 from silence to loud", () => {
    const samples = new Int16Array(8_000);
    for (let i = 4_000; i < 8_000; i++) samples[i] = i % 2 === 0 ? 16_000 : -16_000;
    const levels = levelsFromSamples(samples, 4);
    assert.deepEqual(levels.slice(0, 2), [0, 0]);
    assert.equal(levels[2], 100);
    assert.equal(levelsFromSamples(new Int16Array(0), 3).length, 3);
  });
});

describe("clip store migration", () => {
  it("adds the peaks and favorite columns to a table created before they existed", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(
      "CREATE TABLE voice_clips (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, path TEXT NOT NULL UNIQUE, started_at INTEGER NOT NULL, duration_ms INTEGER NOT NULL, transcript TEXT, transcript_status TEXT NOT NULL DEFAULT 'pending', sound_file TEXT)",
    );
    const store = new VoiceClipStore(db);
    const id = publishClip(store, newClip("p.ogg"));
    store.setPeaks(id, [1, 2, 3]);
    assert.deepEqual(store.get(id)?.peaks, [1, 2, 3]);
    assert.equal(store.get(id)?.favorite, false);
    store.setFavorite(id, true);
    assert.equal(store.get(id)?.favorite, true);
    store.replaceAudio(id, 500);
    assert.deepEqual([store.get(id)?.peaks, store.get(id)?.durationMs], [undefined, 500]);
  });

  it("keeps queued clips off the site until they are published", () => {
    const store = new VoiceClipStore(new DatabaseSync(":memory:"));
    const queued = store.queueClip(newClip("a.ogg", { startedAtMs: 5 }), 0);
    assert.deepEqual(store.list({ limit: 10 }), []);
    assert.deepEqual(store.users(), []);
    assert.equal(store.nextQueued()?.path, "a.ogg");
    const id = store.publish(queued, {
      path: "a.ogg",
      durationMs: 400,
      transcript: "hi",
      status: "done",
    });
    assert.equal(store.nextQueued(), undefined);
    const clip = store.get(id);
    assert.deepEqual(
      [clip?.startedAtMs, clip?.durationMs, clip?.transcript, clip?.transcriptStatus],
      [5, 400, "hi", "done"],
    );
    assert.throws(() =>
      store.publish(queued, { path: "b.ogg", durationMs: 1, transcript: "", status: "done" }),
    );
    assert.equal(store.list({ limit: 10 }).length, 1);
  });
});

describe("audio edits", () => {
  it("validates edit requests and clamps them to the audio", () => {
    assert.deepEqual(
      parseEditSpec({ startMs: -50, endMs: 99_000, noise: "off", clarity: true }, 3000),
      {
        startMs: 0,
        endMs: 3000,
        noise: "off",
        clarity: true,
      },
    );
    assert.equal(
      typeof parseEditSpec({ startMs: 0, endMs: 100, noise: "off", clarity: false }, 3000),
      "string",
    );
    assert.equal(
      typeof parseEditSpec({ startMs: "0", endMs: 900, noise: "off", clarity: false }, 3000),
      "string",
    );
    assert.equal(
      typeof parseEditSpec({ startMs: 0, endMs: 900, noise: "max", clarity: false }, 3000),
      "string",
    );
    assert.equal(typeof parseEditSpec({ startMs: 0, endMs: 900, noise: "off" }, 3000), "string");
    assert.equal(typeof parseEditSpec(null, 3000), "string");
  });

  it("trims, filters, and re-encodes in the file's own format", () => {
    const range = { startMs: 1_250, endMs: 4_000 };
    const args = encodeArgs("/s/in.mp3", "/s/.edit-1.mp3", { range, clarity: true });
    const ss = args.indexOf("-ss");
    assert.deepEqual(args.slice(ss, ss + 4), ["-ss", "1.250", "-to", "4.000"]);
    assert.ok(ss < args.indexOf("-i"), "seeks on the input");
    assert.match(args[args.indexOf("-af") + 1] ?? "", /^highpass=f=90,/);
    assert.equal(args[args.indexOf("-c:a") + 1], "libmp3lame");
    assert.equal(args.at(-1), "/s/.edit-1.mp3");
    const plain = encodeArgs("/r/a.ogg", "/tmp/p.ogg", { clarity: false });
    assert.ok(!plain.includes("-af") && !plain.includes("-ss"));
    assert.equal(plain[plain.indexOf("-c:a") + 1], "libopus");
  });

  it("feeds DeepFilterNet 48 kHz mono speech with the strength picked in the editor", () => {
    const spec: EditSpec = { startMs: 500, endMs: 2_000, noise: "light", clarity: false };
    const input = speechInputArgs("/s/in.m4a", "/tmp/w/speech.wav", spec);
    assert.deepEqual(input.slice(input.indexOf("-ss"), input.indexOf("-ss") + 4), [
      "-ss",
      "0.500",
      "-to",
      "2.000",
    ]);
    assert.deepEqual(input.slice(input.indexOf("-ac"), input.indexOf("-ac") + 4), [
      "-ac",
      "1",
      "-ar",
      "48000",
    ]);
    assert.deepEqual(deepFilterArgs("light", "/tmp/w/speech.wav", "/tmp/w/out"), [
      "-D",
      "-a",
      "18",
      "-o",
      "/tmp/w/out",
      "/tmp/w/speech.wav",
    ]);
    assert.deepEqual(deepFilterArgs("strong", "/tmp/w/speech.wav", "/tmp/w/out"), [
      "-D",
      "--pf",
      "-o",
      "/tmp/w/out",
      "/tmp/w/speech.wav",
    ]);
  });
});

describe("voice control client", () => {
  it("sends the token and turns bot replies and outages into status errors", async () => {
    const seen: { url: string; method: string | undefined; auth: string | null; body: unknown }[] =
      [];
    let reply: () => Promise<Response> = () => Promise.resolve(Response.json({ ok: true }));
    const client = new VoiceControlClient(
      "http://usher:1791",
      "secret-token-0123456",
      (input, init) => {
        const headers = new Headers(init?.headers);
        seen.push({
          url: input instanceof Request ? input.url : input.toString(),
          method: init?.method,
          auth: headers.get("authorization"),
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        });
        return reply();
      },
    );
    await client.play("a b.mp3", false);
    assert.deepEqual(seen[0], {
      url: "http://usher:1791/play",
      method: "POST",
      auth: "Bearer secret-token-0123456",
      body: { path: "a b.mp3", interrupt: false },
    });
    reply = () => Promise.resolve(Response.json({ current: null, paused: false, queue: [] }));
    assert.deepEqual(await client.music(), { current: null, paused: false, queue: [] });
    assert.deepEqual(seen[1], {
      url: "http://usher:1791/music",
      method: "GET",
      auth: "Bearer secret-token-0123456",
      body: undefined,
    });
    await client.music(7);
    assert.equal(seen[2]?.url, "http://usher:1791/music?after=7");
    await client.loopMusic("queue");
    assert.deepEqual(
      [seen[3]?.url, seen[3]?.body],
      ["http://usher:1791/music/loop", { mode: "queue" }],
    );
    const failure = async (status: number, message: RegExp) => {
      await assert.rejects(client.stop(), (error: unknown) => {
        assert.ok(error instanceof VoiceControlError);
        assert.equal(error.status, status);
        assert.match(error.message, message);
        return true;
      });
    };
    reply = () => Promise.resolve(Response.json({ error: "not connected" }, { status: 409 }));
    await failure(409, /not connected/);
    reply = () => Promise.resolve(Response.json({ error: "unauthorized" }, { status: 401 }));
    await failure(502, /unauthorized/);
    reply = () => Promise.reject(new Error("ECONNREFUSED"));
    await failure(503, /not reachable/);
  });
});

describe("web auth", () => {
  it("issues sessions for a Discord user that verify until they expire and reject tampering", () => {
    const sessions = new Sessions(SECRET);
    const user = { id: MEMBER_ID, username: "gjp", avatarUrl: undefined };
    const token = sessions.issue(user, 1_000);
    assert.deepEqual(sessions.verify(token, 2_000), user);
    assert.equal(sessions.verify(token, 1_000 + 8 * 24 * 60 * 60_000), undefined);
    const [payload = "", signature = ""] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify({ id: OWNER_ID, username: "gjp", avatarUrl: null, expires: 9e15 }),
    ).toString("base64url");
    assert.equal(sessions.verify(`${forged}.${signature}`, 2_000), undefined);
    assert.equal(sessions.verify(`${payload}.${signature}x`, 2_000), undefined);
    assert.equal(new Sessions("another secret 0123456").verify(token, 2_000), undefined);
    assert.equal(sessions.verify(undefined, 2_000), undefined);
    assert.equal(sessions.verify("garbage", 2_000), undefined);
  });

  it("matches sign-in state, parses cookies, and limits repeated failures per client", () => {
    assert.equal(stateMatches("abc", "abc"), true);
    assert.equal(stateMatches("abc", "abd"), false);
    assert.equal(stateMatches("", ""), false);
    assert.equal(stateMatches(null, "abc"), false);
    assert.equal(stateMatches("abc", undefined), false);
    assert.equal(readCookie("a=1; usher_session=abc.def", "usher_session"), "abc.def");
    const limiter = new LoginLimiter();
    for (let i = 0; i < 10; i++) limiter.fail("1.2.3.4", i);
    assert.equal(limiter.blocked("1.2.3.4", 10), true);
    assert.equal(limiter.blocked("5.6.7.8", 10), false);
    assert.equal(limiter.blocked("1.2.3.4", 16 * 60_000), false);
  });
});

describe("sound files", () => {
  it("sanitizes upload names and refuses paths outside the root", () => {
    assert.equal(cleanFileName("../../etc/Boom.MP3"), "Boom.mp3");
    assert.equal(cleanFileName("C:\\Users\\me\\vine boom.wav"), "vine boom.wav");
    assert.throws(() => cleanFileName("notes.txt"), /unsupported/);
    assert.throws(() => cleanFileName(".mp3"), /unsupported/);
    assert.throws(() => resolveInside("/sounds", "../data/usher.db"), /escapes/);
    assert.equal(resolveInside("/sounds", "recorded/a.ogg"), "/sounds/recorded/a.ogg");
  });

  it("parses byte ranges", () => {
    assert.deepEqual(parseRange("bytes=0-", 100), { start: 0, end: 99 });
    assert.deepEqual(parseRange("bytes=10-19", 100), { start: 10, end: 19 });
    assert.deepEqual(parseRange("bytes=-10", 100), { start: 90, end: 99 });
    assert.deepEqual(parseRange("bytes=50-500", 100), { start: 50, end: 99 });
    assert.equal(parseRange("bytes=200-", 100), "invalid");
    assert.equal(parseRange(undefined, 100), undefined);
  });
});

describe("speech range", () => {
  it("pads the span whisper heard and skips trims that save almost nothing", () => {
    assert.deepEqual(speechRange([{ startMs: 6_850, endMs: 8_640 }], 15_660), {
      startMs: 6_450,
      endMs: 9_240,
    });
    assert.deepEqual(
      speechRange(
        [
          { startMs: 3_000, endMs: 4_000 },
          { startMs: 100, endMs: 900 },
        ],
        10_000,
      ),
      { startMs: 0, endMs: 4_600 },
    );
    assert.equal(speechRange([{ startMs: 200, endMs: 9_500 }], 10_000), undefined);
    assert.equal(speechRange([], 10_000), undefined);
  });
});

describe("Transcriber", () => {
  let root: string;
  const incoming = () => join(root, "incoming");
  const recordings = () => join(root, "recordings");

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "usher-transcribe-"));
  });

  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const queue = async (store: VoiceClipStore, path: string, audio: Buffer, durationMs = 1000) => {
    await mkdir(join(incoming(), path, ".."), { recursive: true });
    await writeFile(join(incoming(), path), audio);
    return store.queueClip(newClip(path, { durationMs }), 0);
  };

  const published = (store: VoiceClipStore, path: string) =>
    store.list({ limit: 100 }).find((clip) => clip.path === path);

  it("publishes transcribed clips, marks unreadable ones failed, and retries when whisper is down", async () => {
    const store = new VoiceClipStore(new DatabaseSync(":memory:"));
    await queue(store, "u-1/good.ogg", Buffer.from("good"));
    await queue(store, "u-1/bad.ogg", Buffer.from("bad"));
    let whisperUp = false;
    const requests: string[] = [];
    const transcriber = new Transcriber({
      store,
      incomingDir: incoming(),
      recordingsDir: recordings(),
      whisperUrl: "http://whisper:8080",
      log: silentLogger,
      retryBaseMs: 5,
      toWav: (path) => {
        if (path.endsWith("bad.ogg")) {
          return Promise.reject(new ClipUnreadableError("not audio"));
        }
        return Promise.resolve(Buffer.from("RIFF"));
      },
      fetch: (input) => {
        requests.push(input instanceof Request ? input.url : input.toString());
        if (!whisperUp) return Promise.reject(new Error("ECONNREFUSED"));
        return Promise.resolve(Response.json({ text: " Hello there. [BLANK_AUDIO]\n" }));
      },
    });
    transcriber.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(published(store, "u-1/good.ogg"), undefined);
    whisperUp = true;
    await waitFor(() => published(store, "u-1/bad.ogg") !== undefined);
    assert.equal(published(store, "u-1/bad.ogg")?.transcriptStatus, "failed");
    assert.equal(published(store, "u-1/good.ogg")?.transcript, "Hello there.");
    assert.equal(requests[0], "http://whisper:8080/inference");
    assert.equal(await readFile(join(recordings(), "u-1/good.ogg"), "utf8"), "good");
    assert.equal(await readFile(join(recordings(), "u-1/bad.ogg"), "utf8"), "bad");
    assert.deepEqual(await readdir(join(incoming(), "u-1")), []);

    await queue(store, "u-1/later.ogg", Buffer.from("later"));
    transcriber.notify();
    await waitFor(() => published(store, "u-1/later.ogg") !== undefined);
    await transcriber.stop();
  });

  it("deletes clips that contain no speech and drops ones whose file is gone", async () => {
    const store = new VoiceClipStore(new DatabaseSync(":memory:"));
    await queue(store, "u-2/noise.ogg", Buffer.from("noise"));
    await queue(store, "u-2/talk.ogg", Buffer.from("talk"));
    store.queueClip(newClip("u-2/vanished.ogg"), 0);
    const transcriber = new Transcriber({
      store,
      incomingDir: incoming(),
      recordingsDir: recordings(),
      whisperUrl: "http://whisper:8080",
      log: silentLogger,
      toWav: (path) => readFile(path),
      fetch: (_input, init) => {
        const file = (init?.body as FormData).get("file") as Blob;
        return file
          .text()
          .then((text) => Response.json({ text: text === "noise" ? " [BLANK_AUDIO]\n" : " hey" }));
      },
    });
    transcriber.start();
    await waitFor(() => store.nextQueued() === undefined);
    await transcriber.stop();
    assert.deepEqual(
      store.list({ limit: 10 }).map((clip) => [clip.path, clip.transcript]),
      [["u-2/talk.ogg", "hey"]],
    );
    assert.deepEqual(await readdir(join(recordings(), "u-2")), ["talk.ogg"]);
    assert.deepEqual(await readdir(join(incoming(), "u-2")), []);
  });

  it("trims the noise before and after the speech whisper found", async () => {
    const store = new VoiceClipStore(new DatabaseSync(":memory:"));
    await queue(store, "u-3/long.ogg", silentOgg(10), 10_000);
    let format: unknown = null;
    const transcriber = new Transcriber({
      store,
      incomingDir: incoming(),
      recordingsDir: recordings(),
      whisperUrl: "http://whisper:8080",
      log: silentLogger,
      toWav: () => Promise.resolve(Buffer.from("RIFF")),
      fetch: (_input, init) => {
        format = (init?.body as FormData).get("response_format");
        return Promise.resolve(
          Response.json({
            text: " Yeah, she's good.",
            segments: [{ start: 6, end: 7.5, text: " Yeah, she's good." }],
          }),
        );
      },
    });
    transcriber.start();
    await waitFor(() => store.nextQueued() === undefined);
    await transcriber.stop();
    assert.equal(format, "verbose_json");
    const clip = published(store, "u-3/long.ogg");
    assert.equal(clip?.durationMs, 2_500);
    const trimmed = readOggOpus(await readFile(join(recordings(), "u-3/long.ogg")));
    assert.equal(trimmed.packets.length, 125);
  });
});

describe("web server", () => {
  let root: string;
  let base: string;
  let store: VoiceClipStore;
  let leveling: LevelingStore;
  let cookie: string;
  let ownerCookie = "";
  let memberCookie = "";
  let clock = Date.UTC(2026, 11, 18, 17, 0);
  let close: () => Promise<void>;
  const peakCalls: string[] = [];
  const settings = new Map<string, string>();
  const controlCalls: string[] = [];
  let botConnected = true;
  let botBusy = false;
  const voiceControl: VoiceControl = {
    play: (path, interrupt) => {
      controlCalls.push(`play ${path}${interrupt ? "" : " politely"}`);
      if (!botConnected) {
        return Promise.reject(
          new VoiceControlError(409, "the bot is not connected to voice right now"),
        );
      }
      return botBusy && !interrupt
        ? Promise.reject(new VoiceControlError(409, "another sound is playing in voice"))
        : Promise.resolve();
    },
    stop: () => {
      controlCalls.push("stop");
      return Promise.resolve();
    },
    applySettings: () => {
      controlCalls.push("settings");
      return botConnected
        ? Promise.resolve()
        : Promise.reject(new VoiceControlError(503, "the bot is not reachable"));
    },
    music: (after) => {
      if (after !== undefined) controlCalls.push(`wait after ${after}`);
      return Promise.resolve(musicState());
    },
    queueMusic: (tracks, requestedBy) => {
      const added = tracks.map((track) => ({ ...track, queueId: nextQueueId++, requestedBy }));
      musicQueue.push(...added);
      return Promise.resolve(added);
    },
    removeMusic: (queueId) => {
      const index = musicQueue.findIndex((track) => track.queueId === queueId);
      const [removed] = index === -1 || trackVanishes ? [] : musicQueue.splice(index, 1);
      controlCalls.push(`remove ${queueId}`);
      return removed === undefined
        ? Promise.reject(new VoiceControlError(404, "that track is no longer queued"))
        : Promise.resolve(removed);
    },
    pauseMusic: (paused) => {
      controlCalls.push(`pause ${String(paused)}`);
      return Promise.resolve(musicState());
    },
    clearMusic: () => {
      controlCalls.push("clear");
      const cleared = musicQueue.splice(1).length;
      return Promise.resolve(cleared);
    },
    moveMusic: (queueId, index) => {
      controlCalls.push(`move ${queueId} to ${index}`);
      return Promise.resolve(musicState());
    },
    loopMusic: (mode) => {
      controlCalls.push(`loop ${mode}`);
      return Promise.resolve(musicState());
    },
    shuffleMusic: (shuffle) => {
      controlCalls.push(`shuffle ${String(shuffle)}`);
      return Promise.resolve(musicState());
    },
    musicVolume: (volume) => {
      controlCalls.push(`volume ${volume}`);
      return Promise.resolve(musicState());
    },
    seekMusic: (positionMs) => {
      controlCalls.push(`seek ${positionMs}`);
      return Promise.resolve(musicState());
    },
    previousMusic: () => {
      controlCalls.push("previous");
      return Promise.resolve({ done: "previous", state: musicState() });
    },
  };
  const musicQueue: QueuedTrack[] = [];
  let nextQueueId = 1;
  let trackVanishes = false;
  const musicState = (): MusicState => {
    const [current, ...queue] = musicQueue;
    return {
      version: 1,
      current: current === undefined ? null : { ...current, positionMs: 0, status: "playing" },
      paused: false,
      loop: "off",
      shuffle: false,
      volume: 100,
      queue,
      history: [],
    };
  };
  const song = (id: string, title: string): YoutubeTrack => ({
    id,
    title,
    channel: "chan",
    durationMs: 180_000,
  });
  let releaseLookup: (() => void) | undefined;
  const youtube = {
    search: (query: string, page = 1): Promise<SearchPage> =>
      Promise.resolve({
        results: [
          {
            ...song("dQw4w9WgXcQ", `top hit for ${query} on page ${page}`),
            verified: false,
            views: 10,
            description: null,
            blocked: null,
          },
        ],
        nextPage: page + 1,
      }),
    resolve: async (link: string): Promise<Lookup> => {
      if (link.includes("slow")) {
        await new Promise<void>((resolve) => {
          releaseLookup = resolve;
        });
      }
      if (link.includes("list=")) {
        return { tracks: [song("aaaaaaaaaaa", "one"), song("bbbbbbbbbbb", "two")], skipped: 1 };
      }
      if (link.includes("youtu")) return { tracks: [song("ccccccccccc", "solo")], skipped: 0 };
      throw new YoutubeError(400, "that is not a YouTube video or playlist link");
    },
  };
  const fakeRender = async (source: string, target: string, spec: EditSpec) => {
    const original = await readFile(source, "utf8");
    if (original.includes("broken")) throw new Error("ffmpeg exited with 1");
    await writeFile(target, `EDIT ${spec.endMs - spec.startMs} ${spec.noise} ${spec.clarity}`);
  };
  const fakeProbe = async (path: string) => {
    const text = await readFile(path, "utf8");
    if (text.startsWith("EDIT ")) return Number(text.split(" ")[1]);
    if (text.startsWith("OggS")) return 2400;
    return text.startsWith("AUDIO") ? 1500 : undefined;
  };
  const people: Record<string, { id: string; username: string; avatarUrl: undefined }> = {
    "owner-code": { id: OWNER_ID, username: "jaime", avatarUrl: undefined },
    "member-code": { id: MEMBER_ID, username: "gjp", avatarUrl: undefined },
  };
  const signIn: SignIn = {
    authorizeUrl: (state) => `https://discord.example/authorize?state=${state}`,
    signIn: (code) => {
      const person = people[code];
      return person === undefined
        ? Promise.reject(new OAuthError(403, "only members of the Discord server can sign in"))
        : Promise.resolve(person);
    },
  };
  const soundsDir = () => join(root, "sounds");
  const recordingsDir = () => join(root, "recordings");

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "usher-web-"));
    await mkdir(join(recordingsDir(), "jaime-1"), { recursive: true });
    await writeFile(join(recordingsDir(), "jaime-1", "a.ogg"), "OggS-fake-audio");
    const db = new DatabaseSync(":memory:");
    store = new VoiceClipStore(db);
    leveling = new LevelingStore(db);
    const giveXp = (userId: string, amount: number) =>
      leveling.awardXp({
        guildId: LEVELING_CONFIG.guildId,
        userId,
        source: "text",
        amount,
        weekKey: "2026-12-13",
        timestampMs: clock,
      });
    giveXp(OWNER_ID, totalXpForLevel(50));
    giveXp(TOP_ID, totalXpForLevel(20));
    giveXp(MEMBER_ID, totalXpForLevel(10) + 300);
    publishClip(
      store,
      newClip("jaime-1/a.ogg", {
        username: "jaime",
        avatarUrl: "https://cdn.discordapp.com/avatars/1/x.png",
        startedAtMs: Date.UTC(2026, 11, 17, 4, 52),
        durationMs: 2400,
      }),
      "what is going on in here",
    );
    const server = createWebServer({
      signIn,
      sessionSecret: SECRET,
      ownerId: OWNER_ID,
      allowance: new Allowance({
        leveling,
        ledger: new UsageLedger(db),
        soundsOwnedBy: (userId) => store.soundsOwnedBy(userId),
        guildId: LEVELING_CONFIG.guildId,
        ownerId: OWNER_ID,
        timeZone: TZ,
      }),
      now: () => clock,
      clips: store,
      sounds: new SoundLibrary({
        dir: soundsDir(),
        probe: (path) =>
          readFile(path, "utf8").then((text) => (text.startsWith("AUDIO") ? 1500 : undefined)),
        computePeaks: (path) => {
          peakCalls.push(path);
          return Promise.resolve([10, 50, 90]);
        },
      }),
      settings: {
        getValue: (key) => settings.get(key),
        setValue: (key, value) => {
          settings.set(key, value);
        },
      },
      voiceControl,
      youtube,
      editor: new AudioEditor({
        previewDir: join(root, "previews"),
        render: fakeRender,
        probe: fakeProbe,
        maxPreviews: 1,
      }),
      recordingsDir: recordingsDir(),
      timeZone: TZ,
      log: silentLogger,
      computePeaks: (path) => {
        peakCalls.push(path);
        return Promise.resolve([5, 25, 75]);
      },
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      });
  });

  after(async () => {
    await close();
    await rm(root, { recursive: true, force: true });
  });

  const call = (path: string, init: RequestInit = {}) =>
    fetch(`${base}${path}`, {
      ...init,
      headers: { cookie, ...(init.headers as Record<string, string> | undefined) },
      redirect: "manual",
    });

  it("requires a session for pages and APIs and serves the login page openly", async () => {
    cookie = "";
    assert.equal((await call("/")).status, 303);
    assert.equal((await call("/api/sounds")).status, 401);
    assert.equal(
      (await call("/api/sounds?name=x.mp3", { method: "PUT", body: "AUDIO" })).status,
      401,
    );
    const login = await call("/login");
    assert.equal(login.status, 200);
    assert.match(login.headers.get("content-security-policy") ?? "", /default-src 'self'/);
    assert.match(
      login.headers.get("content-security-policy") ?? "",
      /frame-src https:\/\/www\.youtube-nocookie\.com;/,
      "only YouTube's privacy-enhanced player can be embedded",
    );
  });

  it("serves the site icons without a session", async () => {
    cookie = "";
    for (const [path, type] of Object.entries({
      "/favicon.ico": "image/x-icon",
      "/favicon.svg": "image/svg+xml",
      "/apple-touch-icon.png": "image/png",
    })) {
      const icon = await call(path);
      assert.equal(icon.status, 200, path);
      assert.equal(icon.headers.get("content-type"), type);
      assert.ok((await icon.arrayBuffer()).byteLength > 0, path);
    }
  });

  it("signs in with Discord only when the state matches and the user is a member", async () => {
    const start = async () => {
      const response = await call("/auth/discord");
      assert.equal(response.status, 303);
      const state = new URL(response.headers.get("location") ?? "").searchParams.get("state");
      assert.match(state ?? "", /^[0-9a-f]{32}$/);
      assert.match(response.headers.get("set-cookie") ?? "", /SameSite=Lax/);
      return state ?? "";
    };
    const finish = (code: string, state: string, cookieState = state) =>
      call(`/auth/callback?code=${code}&state=${state}`, {
        headers: { cookie: `usher_oauth_state=${cookieState}` },
      });
    const sessionFrom = (response: Response) =>
      (
        response.headers.getSetCookie().find((line) => line.startsWith("usher_session=")) ?? ""
      ).split(";")[0] ?? "";
    const errorOf = (response: Response) =>
      new URL(response.headers.get("location") ?? "", base).searchParams.get("error");

    const forged = await finish("owner-code", await start(), "f".repeat(32));
    assert.equal(forged.status, 303);
    assert.match(errorOf(forged) ?? "", /expired/);
    assert.equal(sessionFrom(forged), "");

    const outsider = await finish("stranger-code", await start());
    assert.match(errorOf(outsider) ?? "", /only members/i);
    assert.equal(sessionFrom(outsider), "");

    const owner = await finish("owner-code", await start());
    assert.equal(owner.headers.get("location"), "/");
    assert.match(
      owner.headers.getSetCookie().find((line) => line.startsWith("usher_session=")) ?? "",
      /HttpOnly; Secure; SameSite=Lax/,
    );
    ownerCookie = sessionFrom(owner);
    memberCookie = sessionFrom(await finish("member-code", await start()));
    cookie = ownerCookie;
    assert.equal((await call("/")).status, 200);
    assert.deepEqual(await (await call("/api/me")).json(), {
      user: { id: OWNER_ID, username: "jaime", avatarUrl: null },
      owner: true,
      status: null,
    });
  });

  it("uploads, lists, streams, and deletes sounds", async () => {
    const upload = await call(`/api/sounds?name=${encodeURIComponent("../Vine Boom.MP3")}`, {
      method: "PUT",
      body: "AUDIO-bytes",
    });
    assert.equal(upload.status, 201);
    assert.deepEqual(await upload.json(), { path: "Vine Boom.mp3" });
    const again = await call("/api/sounds?name=Vine%20Boom.mp3", { method: "PUT", body: "AUDIO" });
    assert.deepEqual(await again.json(), { path: "Vine Boom (2).mp3" });

    const notAudio = await call("/api/sounds?name=x.mp3", { method: "PUT", body: "hello" });
    assert.equal(notAudio.status, 415);
    const badType = await call("/api/sounds?name=x.exe", { method: "PUT", body: "AUDIO" });
    assert.equal(badType.status, 415);
    assert.deepEqual((await readdir(soundsDir())).sort(), ["Vine Boom (2).mp3", "Vine Boom.mp3"]);

    const list = (await (await call("/api/sounds")).json()) as {
      sounds: { path: string; folder: string; durationMs: number }[];
    };
    assert.equal(list.sounds.length, 2);
    assert.equal(list.sounds[0]?.folder, "uploaded");
    assert.equal(list.sounds[0].durationMs, 1500);

    const ranged = await call("/api/sounds/audio?path=Vine%20Boom.mp3", {
      headers: { range: "bytes=0-4" },
    });
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers.get("content-type"), "audio/mpeg");
    assert.equal(await ranged.text(), "AUDIO");
    assert.equal((await call("/api/sounds/audio?path=..%2F..%2Fetc%2Fpasswd")).status, 400);

    const crossSite = await call("/api/sounds?path=Vine%20Boom.mp3", {
      method: "DELETE",
      headers: { origin: "https://evil.example" },
    });
    assert.equal(crossSite.status, 403);
    assert.equal(
      (await call("/api/sounds?path=Vine%20Boom.mp3", { method: "DELETE" })).status,
      200,
    );
    assert.equal(
      (await call("/api/sounds?path=Vine%20Boom.mp3", { method: "DELETE" })).status,
      404,
    );
  });

  it("lists recordings with user info and adds one to sounds/recorded", async () => {
    const users = (await (await call("/api/recordings/users")).json()) as {
      users: { username: string; clipCount: number }[];
    };
    assert.deepEqual(
      users.users.map((user) => [user.username, user.clipCount]),
      [["jaime", 1]],
    );
    const page = (await (await call("/api/recordings")).json()) as {
      clips: { id: number; username: string; avatarUrl: string; transcript: string }[];
      nextBefore: number | null;
    };
    const [clip] = page.clips;
    assert.ok(clip);
    assert.equal(clip.username, "jaime");
    assert.equal(clip.transcript, "what is going on in here");
    assert.equal(page.nextBefore, null);

    const single = (await (await call(`/api/recordings/${clip.id}`)).json()) as {
      clip: { id: number; transcriptStatus: string };
    };
    assert.deepEqual([single.clip.id, single.clip.transcriptStatus], [clip.id, "done"]);
    assert.equal((await call("/api/recordings/999999")).status, 404);

    const audio = await call(`/api/recordings/${clip.id}/audio`);
    assert.equal(audio.headers.get("content-type"), "audio/ogg");
    const etag = audio.headers.get("etag") ?? "";
    const cached = await call(`/api/recordings/${clip.id}/audio`, {
      headers: { "if-none-match": etag },
    });
    assert.equal(cached.status, 304);

    const added = await call(`/api/recordings/${clip.id}/sound`, { method: "POST" });
    assert.equal(added.status, 201);
    const expected = "recorded/jaime - 16-12-26 23.52 - what is going on in here.ogg";
    assert.deepEqual(await added.json(), { path: expected, cost: 0 });
    assert.equal(store.get(clip.id)?.soundFile, expected);
    assert.equal(await readFile(join(soundsDir(), expected), "utf8"), "OggS-fake-audio");

    const sounds = (await (await call("/api/sounds")).json()) as {
      sounds: { path: string; folder: string }[];
    };
    assert.ok(
      sounds.sounds.some((sound) => sound.path === expected && sound.folder === "recorded"),
    );

    await call(`/api/sounds?path=${encodeURIComponent(expected)}`, { method: "DELETE" });
    assert.equal(store.get(clip.id)?.soundFile, undefined);
  });

  it("computes audio levels once and caches them", async () => {
    const [clip] = store.list({ limit: 1 });
    assert.ok(clip);
    peakCalls.length = 0;
    const first = await call(`/api/recordings/${clip.id}/peaks`);
    assert.deepEqual(await first.json(), { peaks: [5, 25, 75] });
    await call(`/api/recordings/${clip.id}/peaks`);
    assert.equal(peakCalls.length, 1);
    const listed = (await (await call("/api/recordings")).json()) as {
      clips: { peaks: number[] | null }[];
    };
    assert.deepEqual(listed.clips[0]?.peaks, [5, 25, 75]);

    await call("/api/sounds?name=levels.mp3", { method: "PUT", body: "AUDIO" });
    const sound = await call("/api/sounds/peaks?path=levels.mp3");
    assert.deepEqual(await sound.json(), { peaks: [10, 50, 90] });
    await call("/api/sounds/peaks?path=levels.mp3");
    assert.equal(peakCalls.filter((path) => path.endsWith("levels.mp3")).length, 1);
    assert.equal((await call("/api/sounds/peaks?path=missing.mp3")).status, 404);
  });

  it("deletes many sounds and recordings at once", async () => {
    for (const name of ["a.mp3", "b.mp3", "c.mp3"]) {
      await call(`/api/sounds?name=${name}`, { method: "PUT", body: "AUDIO" });
    }
    const json = { "content-type": "application/json" };
    const bulkSounds = await call("/api/sounds/delete", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ paths: ["a.mp3", "b.mp3", "gone.mp3"] }),
    });
    assert.deepEqual(await bulkSounds.json(), { deleted: 2 });
    assert.ok((await readdir(soundsDir())).includes("c.mp3"));
    assert.ok(!(await readdir(soundsDir())).includes("a.mp3"));
    const escape = await call("/api/sounds/delete", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ paths: ["../recordings/jaime-1/a.ogg"] }),
    });
    assert.equal(escape.status, 400);

    const ids: number[] = [];
    for (const name of ["x.ogg", "y.ogg"]) {
      await writeFile(join(recordingsDir(), "jaime-1", name), "OggS");
      ids.push(publishClip(store, newClip(`jaime-1/${name}`, { username: "jaime" })));
    }
    const bulkClips = await call("/api/recordings/delete", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ ids: [...ids, 999_999] }),
    });
    assert.deepEqual(await bulkClips.json(), { deleted: 2 });
    assert.equal(store.get(ids[0] ?? 0), undefined);
    assert.ok(!(await readdir(join(recordingsDir(), "jaime-1"))).includes("x.ogg"));
    for (const bad of [{ ids: [] }, { ids: ["1"] }, { nope: true }]) {
      const response = await call("/api/recordings/delete", {
        method: "POST",
        headers: json,
        body: JSON.stringify(bad),
      });
      assert.equal(response.status, 400);
    }
  });

  it("turns voice recording on and off and tells the bot", async () => {
    const json = { "content-type": "application/json" };
    const put = (body: unknown) =>
      call("/api/voice", { method: "PUT", headers: json, body: JSON.stringify(body) });
    assert.deepEqual(await (await call("/api/voice")).json(), { canPlay: true, recording: false });
    controlCalls.length = 0;
    assert.deepEqual(await (await put({ recording: true })).json(), {
      canPlay: true,
      recording: true,
      applied: true,
    });
    assert.equal(settings.get(RECORDING_KEY), "1");
    assert.deepEqual(controlCalls, ["settings"]);
    assert.equal((await put({ recording: "yes" })).status, 400);
    assert.equal((await put({})).status, 400);

    botConnected = false;
    const offline = (await (await put({ recording: false })).json()) as { applied: boolean };
    botConnected = true;
    assert.equal(offline.applied, false, "saved even when the bot can't be told right away");
    assert.equal(settings.get(RECORDING_KEY), "0");
    assert.deepEqual(await (await call("/api/voice")).json(), { canPlay: true, recording: false });
  });

  it("plays and stops sounds in voice through the bot", async () => {
    const json = { "content-type": "application/json" };
    const play = (path: string) =>
      call("/api/soundboard/play", {
        method: "POST",
        headers: json,
        body: JSON.stringify({ path }),
      });
    await call("/api/sounds?name=airhorn.mp3", { method: "PUT", body: "AUDIO" });
    controlCalls.length = 0;
    assert.equal((await play("airhorn.mp3")).status, 200);
    assert.equal((await play("nope.mp3")).status, 404);
    assert.equal((await play("../recordings/jaime-1/a.ogg")).status, 400);
    botConnected = false;
    const offline = await play("airhorn.mp3");
    assert.equal(offline.status, 409);
    assert.match(((await offline.json()) as { error: string }).error, /not connected/);
    botConnected = true;
    assert.equal(
      (await call("/api/soundboard/stop", { method: "POST", headers: json, body: "{}" })).status,
      200,
    );
    assert.deepEqual(controlCalls, ["play airhorn.mp3", "play airhorn.mp3", "stop"]);
  });

  it("previews and applies trims and filters to a recording in place", async () => {
    const [clip] = store.list({ limit: 1 });
    assert.ok(clip);
    const json = { "content-type": "application/json" };
    const edit = (action: string, spec: unknown) =>
      call(`/api/recordings/${clip.id}/${action}`, {
        method: "POST",
        headers: json,
        body: JSON.stringify(spec),
      });

    const before = (await call(`/api/recordings/${clip.id}/audio`)).headers.get("etag") ?? "";
    const preview = await edit("preview", {
      startMs: 0,
      endMs: 2400,
      noise: "strong",
      clarity: true,
    });
    const { url, durationMs } = (await preview.json()) as { url: string; durationMs: number };
    assert.equal(durationMs, 2400);
    assert.equal(await (await call(url)).text(), "EDIT 2400 strong true");
    await edit("preview", { startMs: 0, endMs: 1000, noise: "off", clarity: true });
    assert.equal((await call(url)).status, 404);
    assert.equal((await call("/api/previews/0123456789abcdef01234567")).status, 404);

    assert.equal(
      (await edit("edit", { startMs: 0, endMs: 2400, noise: "off", clarity: false })).status,
      400,
    );
    assert.equal(
      (await edit("edit", { startMs: 100, endMs: 200, noise: "off", clarity: false })).status,
      400,
    );
    assert.equal(
      (await edit("edit", { startMs: 0, endMs: 900, noise: "loud", clarity: false })).status,
      400,
    );

    const applied = await edit("edit", {
      startMs: 400,
      endMs: 9_999,
      noise: "light",
      clarity: false,
    });
    const body = (await applied.json()) as {
      clip: { durationMs: number; peaks: number[] | null };
    };
    assert.deepEqual([body.clip.durationMs, body.clip.peaks], [2000, null]);
    assert.equal(await readFile(join(recordingsDir(), clip.path), "utf8"), "EDIT 2000 light false");
    const fresh = await call(`/api/recordings/${clip.id}/audio`, {
      headers: { "if-none-match": before },
    });
    assert.equal(await fresh.text(), "EDIT 2000 light false");
    assert.equal(
      (await readdir(join(recordingsDir(), "jaime-1"))).filter((name) => name.startsWith("."))
        .length,
      0,
    );
  });

  it("renames and edits sounds and keeps recording links in step", async () => {
    const json = { "content-type": "application/json" };
    const [clip] = store.list({ limit: 1 });
    assert.ok(clip);
    const added = (await (
      await call(`/api/recordings/${clip.id}/sound`, { method: "POST" })
    ).json()) as { path: string };
    const rename = (from: string, name: string) =>
      call("/api/sounds/rename", {
        method: "POST",
        headers: json,
        body: JSON.stringify({ path: from, name }),
      });
    const renamed = await rename(added.path, "best moment.ogg");
    assert.deepEqual(await renamed.json(), { path: "recorded/best moment.ogg" });
    assert.equal(store.get(clip.id)?.soundFile, "recorded/best moment.ogg");

    await call("/api/sounds?name=taken.mp3", { method: "PUT", body: "AUDIO" });
    await call("/api/sounds?name=mine.mp3", { method: "PUT", body: "AUDIO" });
    assert.equal((await rename("mine.mp3", "taken")).status, 409);
    assert.equal((await rename("mine.mp3", "...")).status, 415);
    assert.deepEqual(await (await rename("mine.mp3", "mine")).json(), { path: "mine.mp3" });

    const trimmed = await call(`/api/sounds/edit?path=mine.mp3`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ startMs: 500, endMs: 1500, noise: "off", clarity: true }),
    });
    assert.deepEqual(await trimmed.json(), { path: "mine.mp3" });
    assert.equal(await readFile(join(soundsDir(), "mine.mp3"), "utf8"), "EDIT 1000 off true");

    await writeFile(join(soundsDir(), "broken.mp3"), "AUDIO broken");
    const failed = await call(`/api/sounds/edit?path=broken.mp3`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ startMs: 0, endMs: 1000, noise: "light", clarity: false }),
    });
    assert.equal(failed.status, 422);
    assert.equal(await readFile(join(soundsDir(), "broken.mp3"), "utf8"), "AUDIO broken");
    assert.ok(!(await readdir(soundsDir())).some((name) => name.startsWith(".")));
  });

  it("lists favorite sounds and recordings first and keeps sound favorites through renames", async () => {
    const json = { "content-type": "application/json" };
    const [oldest] = store.list({ limit: 1 });
    assert.ok(oldest);
    const newer = publishClip(store, newClip("jaime-1/newer.ogg", { username: "jaime" }), "hi");
    await writeFile(join(recordingsDir(), "jaime-1", "newer.ogg"), "OggS");
    const favorite = (id: number, value: unknown) =>
      call(`/api/recordings/${id}/favorite`, {
        method: "PUT",
        headers: json,
        body: JSON.stringify({ favorite: value }),
      });
    const starred = (await (await favorite(oldest.id, true)).json()) as {
      clip: { favorite: boolean };
    };
    assert.equal(starred.clip.favorite, true);
    assert.equal((await favorite(oldest.id, "yes")).status, 400);
    assert.equal((await favorite(999_999, true)).status, 404);
    interface Page {
      favorites: { id: number }[];
      clips: { id: number }[];
    }
    const page = (await (await call("/api/recordings")).json()) as Page;
    assert.deepEqual(
      page.favorites.map((clip) => clip.id),
      [oldest.id],
    );
    assert.deepEqual(
      page.clips.map((clip) => clip.id),
      [newer],
    );
    const later = (await (await call(`/api/recordings?before=${newer}`)).json()) as Page;
    assert.deepEqual(later.favorites, [], "favorites only come with the first page");
    await favorite(oldest.id, false);
    const unstarred = (await (await call("/api/recordings")).json()) as Page;
    assert.deepEqual(
      unstarred.clips.map((clip) => clip.id),
      [newer, oldest.id],
    );
    await call(`/api/recordings/${newer}`, { method: "DELETE" });

    await call("/api/sounds?name=zzz.mp3", { method: "PUT", body: "AUDIO" });
    const starSound = (path: string, value: boolean) =>
      call("/api/sounds/favorite", {
        method: "PUT",
        headers: json,
        body: JSON.stringify({ path, favorite: value }),
      });
    assert.equal((await starSound("mine.mp3", true)).status, 200);
    assert.equal((await starSound("missing.mp3", true)).status, 404);
    interface SoundList {
      sounds: { path: string; favorite: boolean }[];
    }
    const listed = (await (await call("/api/sounds")).json()) as SoundList;
    assert.deepEqual(listed.sounds[0], { ...listed.sounds[0], path: "mine.mp3", favorite: true });
    assert.equal(listed.sounds[1]?.favorite, false);

    await call("/api/sounds/rename", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ path: "mine.mp3", name: "ours" }),
    });
    const renamed = (await (await call("/api/sounds")).json()) as SoundList;
    assert.deepEqual([renamed.sounds[0]?.path, renamed.sounds[0]?.favorite], ["ours.mp3", true]);
    await call("/api/sounds?path=ours.mp3", { method: "DELETE" });
    assert.deepEqual([...store.soundFavorites()], []);
  });

  it("deletes a recording's file and row", async () => {
    const [clip] = store.list({ limit: 1 });
    assert.ok(clip);
    assert.equal((await call(`/api/recordings/${clip.id}`, { method: "DELETE" })).status, 200);
    assert.equal(store.get(clip.id), undefined);
    assert.deepEqual(await readdir(join(recordingsDir(), "jaime-1")), []);
    assert.equal((await call(`/api/recordings/${clip.id}`, { method: "DELETE" })).status, 404);
  });

  const asMember = (path: string, init: RequestInit = {}) =>
    fetch(`${base}${path}`, {
      ...init,
      headers: { cookie: memberCookie, ...(init.headers as Record<string, string> | undefined) },
      redirect: "manual",
    });
  const memberStatus = async () =>
    ((await (await asMember("/api/me")).json()) as { status: MemberStatus }).status;
  const costOf = async (response: Response) => {
    assert.ok(response.ok, `expected success, got ${response.status}`);
    return ((await response.json()) as { cost: number }).cost;
  };
  const errorOf = async (response: Response) =>
    ((await response.json()) as { error: string }).error;
  const otherClip = async (name: string) => {
    await mkdir(join(recordingsDir(), "pal-3"), { recursive: true });
    await writeFile(join(recordingsDir(), "pal-3", `${name}.ogg`), "OggS-pal");
    return publishClip(
      store,
      newClip(`pal-3/${name}.ogg`, { userId: TOP_ID, username: "pal", startedAtMs: clock }),
      `${name} said something`,
    );
  };

  it("refuses members owner actions and changes to sounds they did not add", async () => {
    const owned: [string, string, string][] = [
      ["PUT", "/api/voice", "{}"],
      ["POST", "/api/soundboard/stop", "{}"],
      ["DELETE", "/api/sounds?path=mine.mp3", ""],
      ["POST", "/api/sounds/delete", JSON.stringify({ paths: ["mine.mp3"] })],
      ["POST", "/api/sounds/rename", JSON.stringify({ path: "mine.mp3", name: "x" })],
      ["POST", "/api/sounds/edit?path=mine.mp3", "{}"],
      ["POST", "/api/sounds/preview?path=mine.mp3", "{}"],
      ["PUT", "/api/sounds/favorite", "{}"],
      ["POST", "/api/recordings/delete", "{}"],
      ["POST", "/api/recordings/1/edit", "{}"],
      ["POST", "/api/recordings/1/preview", "{}"],
      ["PUT", "/api/recordings/1/favorite", "{}"],
      ["POST", "/api/music/clear", "{}"],
      ["POST", "/api/music/move", "{}"],
    ];
    for (const [method, path, body] of owned) {
      const response = await asMember(path, {
        method,
        headers: { "content-type": "application/json" },
        body,
      });
      assert.equal(response.status, 403, `${method} ${path}`);
    }
    for (const path of [
      "/",
      "/api/sounds",
      "/api/recordings",
      "/api/recordings/users",
      "/api/voice",
      "/api/music",
    ]) {
      assert.equal((await asMember(path)).status, 200, path);
    }
    assert.equal((await asMember("/api/previews/0123456789abcdef01234567")).status, 404);
  });

  it("gives members gold from XP and allowances scaled to the top non-owner level", async () => {
    const status = await memberStatus();
    const xp = totalXpForLevel(10) + 300;
    assert.deepEqual(
      [status.level, status.topLevel, status.xp, status.gold, status.xpToNextGold],
      [10, 20, xp, Math.floor(xp / 500), 500 - (xp % 500)],
    );
    assert.deepEqual(status.play, {
      free: true,
      cost: 0,
      paidToday: 0,
      freeEveryMs: 60 * 60_000,
      nextFreeAtMs: clock,
    });
    assert.deepEqual(status.add, {
      free: true,
      cost: 0,
      paidToday: 0,
      freePerDay: 2,
      freeLeftToday: 2,
    });
    assert.deepEqual(status.remove, {
      free: true,
      cost: 0,
      paidToday: 0,
      freePerDay: 1,
      freeLeftToday: 1,
    });
    assert.deepEqual(status.skip, {
      free: true,
      cost: 0,
      paidToday: 0,
      freePerDay: 2,
      freeLeftToday: 2,
    });
    assert.deepEqual(status.sounds, { owned: 0, cap: 5 });
  });

  it("charges members doubling gold for plays past the free rate and refunds failed ones", async () => {
    await call("/api/sounds?name=horn.mp3", { method: "PUT", body: "AUDIO" });
    const play = () =>
      asMember("/api/soundboard/play", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "horn.mp3" }),
      });
    controlCalls.length = 0;
    assert.equal(await costOf(await play()), 0);
    assert.equal(await costOf(await play()), 1);
    botBusy = true;
    const busy = await play();
    assert.equal(busy.status, 409);
    assert.match(await errorOf(busy), /another sound is playing/);
    botBusy = false;
    botConnected = false;
    assert.equal((await play()).status, 409);
    botConnected = true;
    const afterRefunds = await memberStatus();
    assert.deepEqual(
      [afterRefunds.gold, afterRefunds.play.cost, afterRefunds.play.paidToday],
      [3, 2, 1],
    );
    assert.equal(afterRefunds.play.nextFreeAtMs, clock + 60 * 60_000);
    assert.equal(await costOf(await play()), 2);
    const broke = await play();
    assert.equal(broke.status, 402);
    assert.match(await errorOf(broke), /costs 4 gold and you have 1/);
    clock += 60 * 60_000;
    assert.equal(await costOf(await play()), 0);
    assert.deepEqual(controlCalls, Array(6).fill("play horn.mp3 politely"));
  });

  it("lets members add recordings to sounds free a few times a day, then for gold", async () => {
    const ids = [await otherClip("x"), await otherClip("y"), await otherClip("z")];
    const add = (id: number | undefined) =>
      asMember(`/api/recordings/${String(id)}/sound`, { method: "POST" });
    assert.equal(await costOf(await add(ids[0])), 0);
    assert.equal((await add(ids[0])).status, 409);
    assert.equal(await costOf(await add(ids[1])), 0);
    const broke = await add(ids[2]);
    assert.equal(broke.status, 402);
    assert.match(await errorOf(broke), /costs 10 gold/);
    assert.equal(store.get(ids[2] ?? 0)?.soundFile, undefined);
    const status = await memberStatus();
    assert.deepEqual([status.add.freeLeftToday, status.add.cost], [0, 10]);
    clock += 24 * 60 * 60_000;
    assert.equal(await costOf(await add(ids[2])), 0);
  });

  it("lets members delete recordings not in sounds, their own always free", async () => {
    const [inSounds] = store.list({ userId: TOP_ID, limit: 1 });
    assert.ok(inSounds?.soundFile !== undefined);
    const doomed = await otherClip("p");
    const spared = await otherClip("q");
    await mkdir(join(recordingsDir(), "gjp-2"), { recursive: true });
    await writeFile(join(recordingsDir(), "gjp-2", "me.ogg"), "OggS-me");
    const mine = publishClip(store, newClip("gjp-2/me.ogg", { userId: MEMBER_ID }), "my bad");
    const remove = (id: number) => asMember(`/api/recordings/${id}`, { method: "DELETE" });

    assert.equal((await remove(inSounds.id)).status, 403);
    assert.equal(await costOf(await remove(doomed)), 0);
    assert.equal(store.get(doomed), undefined);
    assert.deepEqual((await readdir(join(recordingsDir(), "pal-3"))).includes("p.ogg"), false);
    const broke = await remove(spared);
    assert.equal(broke.status, 402);
    assert.match(await errorOf(broke), /costs 5 gold/);
    assert.ok(store.get(spared));
    assert.equal(await costOf(await remove(mine)), 0);
    assert.equal(store.get(mine), undefined);
    assert.equal((await memberStatus()).remove.freeLeftToday, 0);
  });

  it("lets members add sounds up to their level's cap and change only their own", async () => {
    const json = { "content-type": "application/json" };
    const upload = (name: string) =>
      asMember(`/api/sounds?name=${encodeURIComponent(name)}`, { method: "PUT", body: "AUDIO" });
    assert.deepEqual((await memberStatus()).sounds, { owned: 3, cap: 5 }, "added recordings count");
    assert.equal((await upload("gjp one.mp3")).status, 201);
    assert.equal((await upload("gjp two.mp3")).status, 201);
    const full = await upload("gjp three.mp3");
    assert.equal(full.status, 403);
    assert.match(await errorOf(full), /5 of 5 sounds/);
    assert.ok(!(await readdir(soundsDir())).includes("gjp three.mp3"));

    const listed = (await (await asMember("/api/sounds")).json()) as {
      sounds: { path: string; addedBy: { userId: string; username: string } | null }[];
    };
    const addedBy = (path: string) => listed.sounds.find((sound) => sound.path === path)?.addedBy;
    assert.deepEqual(addedBy("gjp one.mp3"), { userId: MEMBER_ID, username: "gjp" });
    assert.equal(addedBy("horn.mp3")?.userId, OWNER_ID);

    const renamed = await asMember("/api/sounds/rename", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ path: "gjp one.mp3", name: "gjp first" }),
    });
    assert.deepEqual(await renamed.json(), { path: "gjp first.mp3" });
    const trimmed = await asMember("/api/sounds/edit?path=gjp%20two.mp3", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ startMs: 0, endMs: 1000, noise: "off", clarity: false }),
    });
    assert.equal(trimmed.status, 200);
    const mixed = await asMember("/api/sounds/delete", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ paths: ["gjp first.mp3", "horn.mp3"] }),
    });
    assert.equal(mixed.status, 403);
    assert.ok((await readdir(soundsDir())).includes("gjp first.mp3"), "nothing deleted");
    assert.equal(
      (await asMember("/api/sounds?path=gjp%20first.mp3", { method: "DELETE" })).status,
      200,
    );
    assert.deepEqual((await memberStatus()).sounds, { owned: 4, cap: 5 });
    assert.equal((await upload("gjp three.mp3")).status, 201);
  });

  it("queues YouTube music for free and charges for skipping other people's tracks", async () => {
    const json = { "content-type": "application/json" };
    const queue = (as: typeof call, url: string) =>
      as("/api/music/queue", { method: "POST", headers: json, body: JSON.stringify({ url }) });
    const skip = (as: typeof call, queueId: number | undefined) =>
      as("/api/music/skip", { method: "POST", headers: json, body: JSON.stringify({ queueId }) });
    const state = async () =>
      (await (await asMember("/api/music")).json()) as {
        current: QueuedTrack | null;
        queue: QueuedTrack[];
      };
    const goldBefore = (await memberStatus()).gold;

    assert.deepEqual(await (await queue(call, "https://youtu.be/dQw4w9WgXcQ")).json(), {
      queued: 1,
      skipped: 0,
      first: {
        ...song("ccccccccccc", "solo"),
        queueId: 1,
        requestedBy: { id: OWNER_ID, username: "jaime" },
      },
    });
    const searched = (await (await asMember("/api/music/search?q=rick")).json()) as SearchPage;
    assert.equal(searched.results[0]?.title, "top hit for rick on page 1");
    const more = (await (await asMember("/api/music/search?q=rick&page=2")).json()) as SearchPage;
    assert.deepEqual([more.results[0]?.title, more.nextPage], ["top hit for rick on page 2", 3]);
    assert.equal((await asMember("/api/music/search?q=rick&page=9")).status, 400);
    const playlist = (await (
      await queue(asMember, "https://www.youtube.com/playlist?list=PLx")
    ).json()) as { queued: number; skipped: number };
    assert.deepEqual([playlist.queued, playlist.skipped], [2, 1]);
    assert.equal((await queue(asMember, "never gonna")).status, 400);
    await queue(call, "https://youtu.be/dQw4w9WgXcQ");
    await queue(call, "https://youtu.be/dQw4w9WgXcQ");

    const now = await state();
    const playing = now.current;
    assert.equal(playing?.requestedBy.id, OWNER_ID);
    const mine = now.queue.find((track) => track.requestedBy.id === MEMBER_ID);
    assert.equal(await costOf(await skip(asMember, mine?.queueId)), 0, "own tracks are free");
    assert.equal(await costOf(await skip(asMember, playing.queueId)), 0);
    const owners = (await state()).queue.filter((track) => track.requestedBy.id === OWNER_ID);
    assert.equal(await costOf(await skip(asMember, owners[0]?.queueId)), 0);
    const broke = await skip(asMember, owners[1]?.queueId);
    assert.equal(broke.status, 402);
    assert.match(await errorOf(broke), /costs 5 gold/);
    assert.equal((await skip(asMember, 999)).status, 404);
    trackVanishes = true;
    clock += 24 * 60 * 60_000;
    assert.equal((await skip(asMember, owners[1]?.queueId)).status, 404);
    trackVanishes = false;
    const status = await memberStatus();
    assert.deepEqual([status.skip.freeLeftToday, status.gold], [2, goldBefore], "refunded");
    assert.equal(await costOf(await skip(asMember, owners[1]?.queueId)), 0);

    const slow = queue(asMember, "https://youtu.be/slow");
    await waitFor(() => releaseLookup !== undefined);
    const second = await queue(asMember, "https://youtu.be/dQw4w9WgXcQ");
    assert.equal(second.status, 429);
    releaseLookup?.();
    assert.equal((await slow).status, 200);

    controlCalls.length = 0;
    await call("/api/music/pause", { method: "POST", headers: json, body: '{"paused":true}' });
    await call("/api/music/move", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ queueId: 3, index: 0 }),
    });
    assert.equal(
      (await call("/api/music/move", { method: "POST", headers: json, body: "{}" })).status,
      400,
    );
    await call("/api/music/clear", { method: "POST", headers: json, body: "{}" });
    assert.deepEqual(controlCalls, ["pause true", "move 3 to 0", "clear"]);
  });

  it("lets members steer the music and only seek or rewind songs they added", async () => {
    const json = { "content-type": "application/json" };
    const post = (as: typeof call, route: string, body: unknown) =>
      as(`/api/music/${route}`, { method: "POST", headers: json, body: JSON.stringify(body) });
    musicQueue.length = 0;
    controlCalls.length = 0;

    assert.equal((await post(asMember, "previous", {})).status, 200, "anyone when idle");
    await post(call, "queue", { url: "https://youtu.be/dQw4w9WgXcQ" });
    assert.equal((await post(asMember, "pause", { paused: true })).status, 200);
    assert.equal((await post(asMember, "loop", { mode: "track" })).status, 200);
    assert.equal((await post(asMember, "shuffle", { shuffle: true })).status, 200);
    assert.equal((await post(asMember, "volume", { volume: 35 })).status, 200);
    const seek = await post(asMember, "seek", { positionMs: 5_000 });
    assert.equal(seek.status, 403);
    assert.match(await errorOf(seek), /only jaime can rewind or seek/);
    assert.equal((await post(asMember, "previous", {})).status, 403);
    assert.equal((await post(call, "seek", { positionMs: 5_000 })).status, 200);

    musicQueue.length = 0;
    await post(asMember, "queue", { url: "https://youtu.be/dQw4w9WgXcQ" });
    assert.equal((await post(asMember, "seek", { positionMs: 9_000 })).status, 200);
    assert.equal((await post(asMember, "previous", {})).status, 200);

    for (const [route, body] of [
      ["loop", { mode: "always" }],
      ["shuffle", { shuffle: "yes" }],
      ["volume", { volume: 150 }],
      ["volume", { volume: 2.5 }],
      ["seek", { positionMs: -5 }],
      ["pause", {}],
    ] as const) {
      assert.equal(
        (await post(asMember, route, body)).status,
        400,
        `${route} ${JSON.stringify(body)}`,
      );
    }
    assert.equal((await asMember("/api/music?after=12")).status, 200);
    assert.equal((await asMember("/api/music?after=soon")).status, 400);
    assert.deepEqual(controlCalls, [
      "previous",
      "pause true",
      "loop track",
      "shuffle true",
      "volume 35",
      "seek 5000",
      "seek 9000",
      "previous",
      "wait after 12",
    ]);
  });
});
