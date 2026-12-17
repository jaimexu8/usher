import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { copyFile, link, mkdir, readdir, rm, stat, unlink } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { RECORDED_SOUNDS_DIR } from "../voice/naming.ts";
import { isSoundFileName } from "../voice/soundboard.ts";
import { computePeaks } from "./peaks.ts";

const execFileAsync = promisify(execFile);
const MAX_NAME_CHARS = 180;

export class SoundError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface SoundEntry {
  readonly path: string;
  readonly name: string;
  readonly folder: "uploaded" | "recorded";
  readonly sizeBytes: number;
  readonly durationMs: number | undefined;
  readonly modifiedAtMs: number;
}

export async function probeDurationMs(path: string): Promise<number | undefined> {
  const { stdout } = await execFileAsync("ffprobe", [
    ...["-v", "error", "-select_streams", "a:0"],
    ...["-show_entries", "stream=codec_type:format=duration", "-of", "json", path],
  ]);
  const info = JSON.parse(stdout) as {
    streams?: { codec_type?: string }[];
    format?: { duration?: string };
  };
  if (info.streams?.[0]?.codec_type !== "audio") return undefined;
  const seconds = Number(info.format?.duration);
  return Number.isFinite(seconds) ? Math.round(seconds * 1_000) : 0;
}

export function resolveInside(root: string, relativePath: string): string {
  const absoluteRoot = resolve(root);
  const target = resolve(absoluteRoot, relativePath);
  if (!target.startsWith(absoluteRoot + sep)) {
    throw new SoundError(400, "path escapes its directory");
  }
  return target;
}

export function cleanFileName(raw: string): string {
  const name = basename(raw.replace(/\\/g, "/"))
    .replace(/[\p{Cc}/]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  const ext = extname(name);
  const stem = name
    .slice(0, name.length - ext.length)
    .slice(0, MAX_NAME_CHARS)
    .trim();
  if (stem === "" || !isSoundFileName(`${stem}${ext}`)) {
    throw new SoundError(415, "unsupported file type");
  }
  return `${stem}${ext.toLowerCase()}`;
}

export interface SoundLibraryDeps {
  readonly dir: string;
  readonly probe?: (path: string) => Promise<number | undefined>;
  readonly computePeaks?: (path: string) => Promise<number[]>;
}

export class SoundLibrary {
  readonly #dir: string;
  readonly #probe: (path: string) => Promise<number | undefined>;
  readonly #computePeaks: (path: string) => Promise<number[]>;
  readonly #durations = new Map<string, { key: string; durationMs: number | undefined }>();
  readonly #peaks = new Map<string, { key: string; peaks: Promise<number[]> }>();

  constructor(deps: SoundLibraryDeps) {
    this.#dir = resolve(deps.dir);
    this.#probe = deps.probe ?? probeDurationMs;
    this.#computePeaks = deps.computePeaks ?? computePeaks;
  }

  get dir(): string {
    return this.#dir;
  }

  async list(): Promise<SoundEntry[]> {
    let entries;
    try {
      entries = await readdir(this.#dir, { withFileTypes: true, recursive: true });
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const sounds = await Promise.all(
      entries
        .filter((entry) => entry.isFile() && isSoundFileName(entry.name))
        .map(async (entry): Promise<SoundEntry | undefined> => {
          const absolute = join(entry.parentPath, entry.name);
          const path = relative(this.#dir, absolute);
          const info = await stat(absolute).catch(() => undefined);
          if (info === undefined) return undefined;
          return {
            path,
            name: entry.name,
            folder: path.startsWith(`${RECORDED_SOUNDS_DIR}${sep}`) ? "recorded" : "uploaded",
            sizeBytes: info.size,
            durationMs: await this.#duration(absolute, `${info.size}:${info.mtimeMs}`),
            modifiedAtMs: info.mtimeMs,
          };
        }),
    );
    const present = sounds.filter((sound) => sound !== undefined);
    const live = new Set(present.map((sound) => join(this.#dir, sound.path)));
    for (const cache of [this.#durations, this.#peaks]) {
      for (const path of cache.keys()) {
        if (!live.has(path)) cache.delete(path);
      }
    }
    return present.sort((a, b) => b.modifiedAtMs - a.modifiedAtMs);
  }

  file(relativePath: string): string {
    const path = resolveInside(this.#dir, relativePath);
    if (!isSoundFileName(basename(path))) throw new SoundError(404, "not a sound file");
    return path;
  }

  async peaks(relativePath: string): Promise<number[]> {
    const path = this.file(relativePath);
    const info = await stat(path).catch(() => undefined);
    if (info?.isFile() !== true) throw new SoundError(404, "sound not found");
    const key = `${info.size}:${info.mtimeMs}`;
    const cached = this.#peaks.get(path);
    if (cached?.key === key) return cached.peaks;
    const peaks = this.#computePeaks(path);
    this.#peaks.set(path, { key, peaks });
    peaks.catch(() => {
      if (this.#peaks.get(path)?.peaks === peaks) this.#peaks.delete(path);
    });
    return peaks;
  }

  async upload(rawName: string, body: Readable, maxBytes: number): Promise<string> {
    const name = cleanFileName(rawName);
    await mkdir(this.#dir, { recursive: true });
    const tmp = join(this.#dir, `.upload-${randomBytes(8).toString("hex")}.part`);
    try {
      let size = 0;
      await pipeline(
        body,
        async function* (source: AsyncIterable<Buffer>) {
          for await (const chunk of source) {
            size += chunk.length;
            if (size > maxBytes) throw new SoundError(413, "file is too large");
            yield chunk;
          }
        },
        createWriteStream(tmp, { flags: "wx" }),
      );
      if (size === 0) throw new SoundError(400, "file is empty");
      const durationMs = await this.#probe(tmp).catch(() => undefined);
      if (durationMs === undefined) throw new SoundError(415, "file is not playable audio");
      return await this.#placeUnique(tmp, this.#dir, name, true);
    } finally {
      await rm(tmp, { force: true });
    }
  }

  async addCopy(source: string, baseName: string): Promise<string> {
    const dir = join(this.#dir, RECORDED_SOUNDS_DIR);
    await mkdir(dir, { recursive: true });
    return this.#placeUnique(source, dir, `${baseName}${extname(source)}`, false);
  }

  async rename(relativePath: string, rawName: string): Promise<string> {
    const source = this.file(relativePath);
    const ext = extname(source);
    const typed = rawName.trim();
    const stem =
      extname(typed).toLowerCase() === ext.toLowerCase() ? typed.slice(0, -ext.length) : typed;
    const target = join(dirname(source), cleanFileName(`${stem}${ext}`));
    if (target === source) return relative(this.#dir, source);
    try {
      await link(source, target);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") throw new SoundError(409, "a sound with that name already exists");
      if (code === "ENOENT") throw new SoundError(404, "sound not found");
      throw error;
    }
    await unlink(source);
    return relative(this.#dir, target);
  }

  async remove(relativePath: string): Promise<void> {
    try {
      await unlink(this.file(relativePath));
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new SoundError(404, "sound not found");
      }
      throw error;
    }
  }

  async #placeUnique(source: string, dir: string, name: string, move: boolean): Promise<string> {
    const ext = extname(name);
    const stem = name.slice(0, name.length - ext.length);
    for (let n = 1; n < 1_000; n++) {
      const target = join(dir, n === 1 ? name : `${stem} (${n})${ext}`);
      try {
        if (move) {
          await link(source, target);
        } else {
          await copyFile(source, target, constants.COPYFILE_EXCL);
        }
        return relative(this.#dir, target);
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    throw new SoundError(409, `too many sounds named ${name}`);
  }

  async #duration(path: string, key: string): Promise<number | undefined> {
    const cached = this.#durations.get(path);
    if (cached?.key === key) return cached.durationMs;
    const durationMs = await this.#probe(path).catch(() => undefined);
    this.#durations.set(path, { key, durationMs });
    return durationMs;
  }
}
