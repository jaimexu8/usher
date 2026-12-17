import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Logger } from "../log.ts";
import { cleanTranscript } from "./naming.ts";
import { OggParseError, trimOggOpus } from "./ogg-opus.ts";
import type { PublishedClip, QueuedClip, VoiceClipStore } from "./store.ts";

const RETRY_BASE_MS = 15_000;
const RETRY_MAX_MS = 5 * 60_000;
const SPEECH_PAD_BEFORE_MS = 400;
const SPEECH_PAD_AFTER_MS = 600;
const MIN_TRIM_SAVING_MS = 250;

export class ClipUnreadableError extends Error {}

export function wavForWhisper(path: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(
      "ffmpeg",
      ["-v", "error", "-i", path, "-ar", "16000", "-ac", "1", "-f", "wav", "pipe:1"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const chunks: Buffer[] = [];
    let stderr = "";
    ffmpeg.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    ffmpeg.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-2_000);
    });
    ffmpeg.once("error", reject);
    ffmpeg.once("close", (code) => {
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new ClipUnreadableError(`ffmpeg exited with ${code ?? "?"}: ${stderr.trim()}`));
    });
  });
}

export interface SpeechSegment {
  readonly startMs: number;
  readonly endMs: number;
}

export function speechRange(
  segments: readonly SpeechSegment[],
  durationMs: number,
): SpeechSegment | undefined {
  if (segments.length === 0) return undefined;
  const startMs = Math.max(
    0,
    Math.min(...segments.map((segment) => segment.startMs)) - SPEECH_PAD_BEFORE_MS,
  );
  const endMs = Math.min(
    durationMs,
    Math.max(...segments.map((segment) => segment.endMs)) + SPEECH_PAD_AFTER_MS,
  );
  if (endMs <= startMs || endMs - startMs > durationMs - MIN_TRIM_SAVING_MS) return undefined;
  return { startMs, endMs };
}

interface WhisperResult {
  readonly text: string;
  readonly segments: SpeechSegment[];
}

function parseSegments(raw: unknown): SpeechSegment[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((segment: unknown) => {
    if (typeof segment !== "object" || segment === null) return [];
    const { start, end } = segment as { start?: unknown; end?: unknown };
    if (typeof start !== "number" || typeof end !== "number" || !(end > start)) return [];
    return [{ startMs: start * 1_000, endMs: end * 1_000 }];
  });
}

async function writeAtomic(path: string, data: Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomBytes(6).toString("hex")}.part`;
  try {
    await writeFile(tmp, data, { flag: "wx" });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

export interface TranscriberDeps {
  readonly store: Pick<VoiceClipStore, "nextQueued" | "publish" | "dropQueued">;
  readonly incomingDir: string;
  readonly recordingsDir: string;
  readonly whisperUrl: string;
  readonly log: Logger;
  readonly toWav?: (path: string) => Promise<Buffer>;
  readonly fetch?: typeof fetch;
  readonly retryBaseMs?: number;
}

export class Transcriber {
  readonly #store: TranscriberDeps["store"];
  readonly #incomingDir: string;
  readonly #recordingsDir: string;
  readonly #inferenceUrl: string;
  readonly #log: Logger;
  readonly #toWav: (path: string) => Promise<Buffer>;
  readonly #fetch: typeof fetch;
  readonly #retryBaseMs: number;
  #running: Promise<void> | undefined;
  #wake: (() => void) | undefined;
  #retryTimer: NodeJS.Timeout | undefined;
  #failures = 0;
  #stopped = false;

  constructor(deps: TranscriberDeps) {
    this.#store = deps.store;
    this.#incomingDir = deps.incomingDir;
    this.#recordingsDir = deps.recordingsDir;
    this.#inferenceUrl = new URL("/inference", deps.whisperUrl).toString();
    this.#log = deps.log;
    this.#toWav = deps.toWav ?? wavForWhisper;
    this.#fetch = deps.fetch ?? fetch;
    this.#retryBaseMs = deps.retryBaseMs ?? RETRY_BASE_MS;
  }

  start(): void {
    this.#running ??= this.#run();
  }

  notify(): void {
    if (this.#retryTimer !== undefined) return;
    this.#wake?.();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#wake?.();
    await this.#running;
  }

  async #run(): Promise<void> {
    while (!this.#stopped) {
      const clip = this.#store.nextQueued();
      if (clip === undefined) {
        await new Promise<void>((resolve) => {
          this.#wake = resolve;
        });
        this.#wake = undefined;
        continue;
      }
      try {
        await this.#process(clip);
        this.#failures = 0;
      } catch (error: unknown) {
        this.#failures += 1;
        const delayMs = Math.min(RETRY_MAX_MS, this.#retryBaseMs * 2 ** (this.#failures - 1));
        const detail = error instanceof Error ? error.message : String(error);
        this.#log.warn(
          `transcription of ${clip.path} failed (${detail}); retrying in ${delayMs}ms`,
        );
        await new Promise<void>((resolve) => {
          this.#wake = resolve;
          this.#retryTimer = setTimeout(resolve, delayMs);
        });
        clearTimeout(this.#retryTimer);
        this.#retryTimer = undefined;
        this.#wake = undefined;
      }
    }
  }

  async #process(clip: QueuedClip): Promise<void> {
    const source = join(this.#incomingDir, clip.path);
    const original = await readFile(source).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    if (original === undefined) {
      this.#log.warn(`queued clip ${clip.path} is missing; dropping it`);
      this.#store.dropQueued(clip.id);
      return;
    }
    let result: WhisperResult;
    try {
      result = await this.#transcribe(source);
    } catch (error: unknown) {
      if (!(error instanceof ClipUnreadableError)) throw error;
      this.#log.warn(`cannot transcribe ${clip.path}: ${error.message}`);
      await this.#publish(clip, source, original, {
        path: clip.path,
        durationMs: clip.durationMs,
        transcript: undefined,
        status: "failed",
      });
      return;
    }
    if (result.text === "") {
      await rm(source, { force: true });
      this.#store.dropQueued(clip.id);
      return;
    }
    let audio: Buffer = original;
    let durationMs = clip.durationMs;
    const range = speechRange(result.segments, clip.durationMs);
    if (range !== undefined) {
      try {
        const trimmed = trimOggOpus(audio, range.startMs, range.endMs);
        audio = trimmed.data;
        durationMs = trimmed.durationMs;
      } catch (error: unknown) {
        if (!(error instanceof OggParseError)) throw error;
        this.#log.warn(`keeping ${clip.path} untrimmed: ${error.message}`);
      }
    }
    await this.#publish(clip, source, audio, {
      path: clip.path,
      durationMs,
      transcript: result.text,
      status: "done",
    });
  }

  async #publish(
    clip: QueuedClip,
    source: string,
    audio: Buffer,
    published: PublishedClip,
  ): Promise<void> {
    await writeAtomic(join(this.#recordingsDir, published.path), audio);
    this.#store.publish(clip.id, published);
    await rm(source, { force: true });
  }

  async #transcribe(path: string): Promise<WhisperResult> {
    const wav = await this.#toWav(path);
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "clip.wav");
    form.append("response_format", "verbose_json");
    form.append("temperature", "0");
    const response = await this.#fetch(this.#inferenceUrl, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) {
      throw new Error(`whisper responded ${response.status}`);
    }
    const body = (await response.json()) as { text?: unknown; error?: unknown; segments?: unknown };
    if (typeof body.error === "string") {
      throw new ClipUnreadableError(`whisper error: ${body.error}`);
    }
    if (typeof body.text !== "string") {
      throw new Error(`whisper returned no text: ${JSON.stringify(body).slice(0, 200)}`);
    }
    return { text: cleanTranscript(body.text), segments: parseSegments(body.segments) };
  }
}
