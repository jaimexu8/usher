import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { EndBehaviorType, type VoiceReceiver } from "@discordjs/voice";
import type { Logger } from "../log.ts";
import { OPUS_SILENCE_FRAME, OggOpusWriter, opusPacketSamples } from "./ogg-opus.ts";

const FRAME_MS = 20;
const DEFAULT_SILENCE_MS = 1_000;
const DEFAULT_MIN_SPEECH_MS = 500;
const DEFAULT_MAX_CLIP_MS = 5 * 60_000;

export type ClipReceiver = Pick<VoiceReceiver, "speaking" | "subscribe">;

export interface SavedClip {
  readonly userId: string;
  readonly path: string;
  readonly startedAtMs: number;
  readonly durationMs: number;
}

export interface VoiceRecorderDeps {
  readonly dir: string;
  readonly log: Logger;
  readonly isBot: (userId: string) => boolean;
  readonly username: (userId: string) => string;
  readonly onClip?: (clip: SavedClip) => void;
  readonly enabled?: boolean;
  readonly now?: () => number;
  readonly silenceMs?: number;
  readonly minSpeechMs?: number;
  readonly maxClipMs?: number;
}

interface Clip {
  readonly writer: OggOpusWriter;
  readonly startedAtMs: number;
  speechMs: number;
}

interface Session {
  readonly userId: string;
  readonly stream: Readable;
  clip: Clip;
  lastPacketAtMs: number;
}

export function clipFileName(startedAtMs: number): string {
  return `${new Date(startedAtMs).toISOString().replaceAll(":", "-")}.ogg`;
}

export function userDirName(username: string, userId: string): string {
  const safe = username.replace(/[^\w.-]/g, "_").replace(/^\.+/, "_");
  return safe === "" ? userId : `${safe}-${userId}`;
}

export class VoiceRecorder {
  readonly #dir: string;
  readonly #log: Logger;
  readonly #isBot: (userId: string) => boolean;
  readonly #username: (userId: string) => string;
  readonly #onClip: (clip: SavedClip) => void;
  readonly #now: () => number;
  readonly #silenceMs: number;
  readonly #minSpeechMs: number;
  readonly #maxClipMs: number;
  readonly #sessions = new Map<string, Session>();
  readonly #writes = new Set<Promise<void>>();
  readonly #onSpeakingStart = (userId: string): void => {
    this.#startSession(userId);
  };
  #receiver: ClipReceiver | undefined;
  #enabled: boolean;
  #stopped = false;

  constructor(deps: VoiceRecorderDeps) {
    this.#dir = deps.dir;
    this.#log = deps.log;
    this.#isBot = deps.isBot;
    this.#username = deps.username;
    this.#onClip = deps.onClip ?? (() => undefined);
    this.#enabled = deps.enabled ?? true;
    this.#now = deps.now ?? (() => Date.now());
    this.#silenceMs = deps.silenceMs ?? DEFAULT_SILENCE_MS;
    this.#minSpeechMs = deps.minSpeechMs ?? DEFAULT_MIN_SPEECH_MS;
    this.#maxClipMs = deps.maxClipMs ?? DEFAULT_MAX_CLIP_MS;
  }

  attach(receiver: ClipReceiver): void {
    if (this.#stopped || receiver === this.#receiver) return;
    this.#detach();
    this.#receiver = receiver;
    if (this.#enabled) receiver.speaking.on("start", this.#onSpeakingStart);
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  setEnabled(enabled: boolean): void {
    if (enabled === this.#enabled) return;
    this.#enabled = enabled;
    const receiver = this.#receiver;
    if (receiver === undefined || this.#stopped) return;
    if (enabled) {
      receiver.speaking.on("start", this.#onSpeakingStart);
    } else {
      receiver.speaking.off("start", this.#onSpeakingStart);
      this.#endSessions();
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#detach();
    await Promise.all(this.#writes);
  }

  #detach(): void {
    this.#receiver?.speaking.off("start", this.#onSpeakingStart);
    this.#receiver = undefined;
    this.#endSessions();
  }

  #endSessions(): void {
    for (const session of [...this.#sessions.values()]) {
      this.#endSession(session);
      session.stream.destroy();
    }
  }

  #startSession(userId: string): void {
    if (this.#stopped || !this.#enabled || this.#receiver === undefined) return;
    if (this.#sessions.has(userId) || this.#isBot(userId)) return;

    const stream = this.#receiver.subscribe(userId, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: this.#silenceMs },
    });
    const now = this.#now();
    const session: Session = { userId, stream, clip: this.#newClip(now), lastPacketAtMs: now };
    this.#sessions.set(userId, session);

    stream.on("data", (packet: Buffer) => {
      this.#onPacket(session, packet);
    });
    stream.once("end", () => {
      this.#endSession(session);
    });
    stream.once("close", () => {
      this.#endSession(session);
    });
    stream.once("error", (error) => {
      this.#log.warn(`voice receive stream for ${userId} failed: ${error.message}`);
      this.#endSession(session);
    });
  }

  #newClip(startedAtMs: number): Clip {
    return { writer: new OggOpusWriter(), startedAtMs, speechMs: 0 };
  }

  #onPacket(session: Session, packet: Buffer): void {
    if (this.#sessions.get(session.userId) !== session) return;
    const now = this.#now();
    const missingFrames = Math.round((now - session.lastPacketAtMs) / FRAME_MS) - 1;
    session.lastPacketAtMs = now;
    const { clip } = session;
    const fill = Math.min(missingFrames, Math.ceil(this.#silenceMs / FRAME_MS));
    if (clip.writer.durationMs > 0) {
      for (let i = 0; i < fill; i++) clip.writer.addPacket(OPUS_SILENCE_FRAME);
    }
    clip.writer.addPacket(packet);
    if (!packet.equals(OPUS_SILENCE_FRAME)) {
      clip.speechMs += (opusPacketSamples(packet) * 1_000) / 48_000;
    }
    if (clip.writer.durationMs >= this.#maxClipMs) {
      this.#saveClip(session.userId, clip);
      session.clip = this.#newClip(now);
    }
  }

  #endSession(session: Session): void {
    if (this.#sessions.get(session.userId) !== session) return;
    this.#sessions.delete(session.userId);
    this.#saveClip(session.userId, session.clip);
  }

  #saveClip(userId: string, clip: Clip): void {
    if (clip.speechMs < this.#minSpeechMs) return;
    const durationMs = clip.writer.durationMs;
    const data = clip.writer.finish();
    const relativePath = join(
      userDirName(this.#username(userId), userId),
      clipFileName(clip.startedAtMs),
    );
    const path = join(this.#dir, relativePath);
    const write = (async () => {
      await mkdir(dirname(path), { recursive: true });
      const tmp = `${path}.part`;
      await writeFile(tmp, data);
      await rename(tmp, path);
      this.#onClip({ userId, path: relativePath, startedAtMs: clip.startedAtMs, durationMs });
    })().catch((error: unknown) => {
      this.#log.error(`failed to save voice clip ${path}`, error);
    });
    this.#writes.add(write);
    void write.finally(() => this.#writes.delete(write));
  }
}
