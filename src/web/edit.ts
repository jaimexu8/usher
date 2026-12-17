import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { probeDurationMs } from "./sounds.ts";

export const MIN_EDIT_MS = 200;
export const NOISE_LEVELS = ["off", "light", "strong"] as const;
export type NoiseReduction = (typeof NOISE_LEVELS)[number];

export interface EditSpec {
  readonly startMs: number;
  readonly endMs: number;
  readonly noise: NoiseReduction;
  readonly clarity: boolean;
}

export function parseEditSpec(body: unknown, durationMs: number): EditSpec | string {
  if (typeof body !== "object" || body === null) return "expected a JSON object";
  const { startMs, endMs, noise, clarity } = body as Record<string, unknown>;
  if (typeof startMs !== "number" || typeof endMs !== "number") {
    return "startMs and endMs must be numbers";
  }
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return "startMs and endMs must be finite";
  }
  const start = Math.max(0, Math.round(startMs));
  const end = Math.min(durationMs, Math.round(endMs));
  if (end - start < MIN_EDIT_MS) return `keep at least ${MIN_EDIT_MS}ms of audio`;
  if (!NOISE_LEVELS.includes(noise as NoiseReduction)) {
    return `noise must be one of ${NOISE_LEVELS.join(", ")}`;
  }
  if (typeof clarity !== "boolean") return "clarity must be true or false";
  return { startMs: start, endMs: end, noise: noise as NoiseReduction, clarity };
}

export function changesAudio(spec: EditSpec, durationMs: number): boolean {
  return spec.startMs > 0 || spec.endMs < durationMs || spec.noise !== "off" || spec.clarity;
}

export const MAX_DENOISE_MS = 15 * 60_000;

const CLARITY_FILTERS = [
  "highpass=f=90",
  "lowpass=f=12000",
  "equalizer=f=250:t=q:w=1:g=-2",
  "equalizer=f=3200:t=q:w=1:g=4",
  "acompressor=threshold=0.05:ratio=3:attack=5:release=150:makeup=2",
  "alimiter=limit=0.97",
];

const OPUS = ["-c:a", "libopus", "-b:a", "96k"];
const AAC = ["-c:a", "aac", "-b:a", "160k"];
const ENCODERS: Readonly<Record<string, readonly string[]>> = {
  ".ogg": OPUS,
  ".opus": OPUS,
  ".webm": OPUS,
  ".mp3": ["-c:a", "libmp3lame", "-q:a", "2"],
  ".wav": ["-c:a", "pcm_s16le"],
  ".flac": ["-c:a", "flac"],
  ".m4a": AAC,
  ".aac": AAC,
};

function trimArgs(range: { startMs: number; endMs: number } | undefined): string[] {
  if (range === undefined) return [];
  return ["-ss", (range.startMs / 1_000).toFixed(3), "-to", (range.endMs / 1_000).toFixed(3)];
}

export function encodeArgs(
  source: string,
  target: string,
  options: { range?: { startMs: number; endMs: number }; clarity: boolean },
): string[] {
  const encoder = ENCODERS[extname(target).toLowerCase()];
  if (encoder === undefined) throw new Error(`no encoder for ${extname(target)}`);
  return [
    ...["-v", "error", "-y", ...trimArgs(options.range)],
    ...["-i", source, "-map", "0:a:0", "-map_metadata", "-1"],
    ...(options.clarity ? ["-af", CLARITY_FILTERS.join(",")] : []),
    ...encoder,
    target,
  ];
}

export function speechInputArgs(source: string, target: string, spec: EditSpec): string[] {
  return [
    ...["-v", "error", "-y", ...trimArgs(spec)],
    ...["-i", source, "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-c:a", "pcm_s16le", target],
  ];
}

export function deepFilterArgs(
  level: Exclude<NoiseReduction, "off">,
  input: string,
  outputDir: string,
): string[] {
  return ["-D", ...(level === "light" ? ["-a", "18"] : ["--pf"]), "-o", outputDir, input];
}

function run(command: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-2_000);
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exited with ${code ?? "?"}: ${stderr.trim()}`));
    });
  });
}

export async function renderWithFfmpeg(
  source: string,
  target: string,
  spec: EditSpec,
): Promise<void> {
  if (spec.noise === "off") {
    await run("ffmpeg", encodeArgs(source, target, { range: spec, clarity: spec.clarity }));
    return;
  }
  if (spec.endMs - spec.startMs > MAX_DENOISE_MS) {
    throw new Error(`noise reduction works on up to ${MAX_DENOISE_MS / 60_000} minutes`);
  }
  const work = await mkdtemp(join(tmpdir(), "usher-denoise-"));
  try {
    const speech = join(work, "speech.wav");
    const outputDir = join(work, "out");
    await run("ffmpeg", speechInputArgs(source, speech, spec));
    await run("deep-filter", deepFilterArgs(spec.noise, speech, outputDir));
    await run(
      "ffmpeg",
      encodeArgs(join(outputDir, "speech.wav"), target, { clarity: spec.clarity }),
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export interface AudioEditorDeps {
  readonly previewDir: string;
  readonly render?: (source: string, target: string, spec: EditSpec) => Promise<void>;
  readonly probe?: (path: string) => Promise<number | undefined>;
  readonly maxPreviews?: number;
}

export class AudioEditor {
  readonly #previewDir: string;
  readonly #render: (source: string, target: string, spec: EditSpec) => Promise<void>;
  readonly #probe: (path: string) => Promise<number | undefined>;
  readonly #maxPreviews: number;
  readonly #previews = new Map<string, string>();

  constructor(deps: AudioEditorDeps) {
    this.#previewDir = deps.previewDir;
    this.#render = deps.render ?? renderWithFfmpeg;
    this.#probe = deps.probe ?? probeDurationMs;
    this.#maxPreviews = deps.maxPreviews ?? 8;
  }

  async durationMs(path: string): Promise<number | undefined> {
    return this.#probe(path).catch(() => undefined);
  }

  async apply(path: string, spec: EditSpec): Promise<number> {
    const tmp = join(dirname(path), `.edit-${randomBytes(6).toString("hex")}${extname(path)}`);
    try {
      await this.#render(path, tmp, spec);
      const durationMs = await this.#probe(tmp);
      if (durationMs === undefined) throw new Error(`edited ${basename(path)} has no audio`);
      await rename(tmp, path);
      return durationMs;
    } finally {
      await rm(tmp, { force: true });
    }
  }

  async preview(path: string, spec: EditSpec): Promise<{ id: string; durationMs: number }> {
    await mkdir(this.#previewDir, { recursive: true });
    const id = randomBytes(12).toString("hex");
    const target = join(this.#previewDir, `${id}.ogg`);
    try {
      await this.#render(path, target, spec);
      const durationMs = await this.#probe(target);
      if (durationMs === undefined) throw new Error("preview has no audio");
      this.#previews.set(id, target);
      await this.#prune();
      return { id, durationMs };
    } catch (error) {
      await rm(target, { force: true });
      throw error;
    }
  }

  previewFile(id: string): string | undefined {
    return this.#previews.get(id);
  }

  async #prune(): Promise<void> {
    while (this.#previews.size > this.#maxPreviews) {
      const [oldest, file] = this.#previews.entries().next().value ?? [];
      if (oldest === undefined || file === undefined) return;
      this.#previews.delete(oldest);
      await rm(file, { force: true });
    }
  }
}
