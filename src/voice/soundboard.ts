import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  createAudioPlayer,
  createAudioResource,
  type AudioPlayer,
  type AudioResource,
  type VoiceConnection,
} from "@discordjs/voice";
import type { Logger } from "../log.ts";

export const SOUND_EXTENSIONS: ReadonlySet<string> = new Set([
  ".mp3",
  ".wav",
  ".ogg",
  ".opus",
  ".m4a",
  ".aac",
  ".flac",
  ".webm",
]);

export const SOUNDBOARD_KEYS = {
  paused: "soundboard:paused",
  minMinutes: "soundboard:min_minutes",
  maxMinutes: "soundboard:max_minutes",
} as const;
export const MAX_INTERVAL_MINUTES = 24 * 60;

export interface SoundboardSettings {
  readonly paused: boolean;
  readonly minMinutes: number;
  readonly maxMinutes: number;
}

export const DEFAULT_SOUNDBOARD_SETTINGS: SoundboardSettings = {
  paused: false,
  minMinutes: 5,
  maxMinutes: 15,
};

export interface SettingsStore {
  getValue(key: string): string | undefined;
  setValue(key: string, value: string): void;
}

export function validInterval(minMinutes: number, maxMinutes: number): boolean {
  return (
    Number.isInteger(minMinutes) &&
    Number.isInteger(maxMinutes) &&
    minMinutes >= 1 &&
    minMinutes <= maxMinutes &&
    maxMinutes <= MAX_INTERVAL_MINUTES
  );
}

export function readSoundboardSettings(store: Pick<SettingsStore, "getValue">): SoundboardSettings {
  const minMinutes = Number(store.getValue(SOUNDBOARD_KEYS.minMinutes));
  const maxMinutes = Number(store.getValue(SOUNDBOARD_KEYS.maxMinutes));
  const interval = validInterval(minMinutes, maxMinutes)
    ? { minMinutes, maxMinutes }
    : DEFAULT_SOUNDBOARD_SETTINGS;
  return {
    paused: store.getValue(SOUNDBOARD_KEYS.paused) === "1",
    minMinutes: interval.minMinutes,
    maxMinutes: interval.maxMinutes,
  };
}

export function saveSoundboardSettings(
  store: Pick<SettingsStore, "setValue">,
  settings: SoundboardSettings,
): void {
  if (!validInterval(settings.minMinutes, settings.maxMinutes)) {
    throw new RangeError("invalid random sound interval");
  }
  store.setValue(SOUNDBOARD_KEYS.paused, settings.paused ? "1" : "0");
  store.setValue(SOUNDBOARD_KEYS.minMinutes, String(settings.minMinutes));
  store.setValue(SOUNDBOARD_KEYS.maxMinutes, String(settings.maxMinutes));
}

export function soundFilePath(dir: string, relativePath: string): string | undefined {
  const root = resolve(dir);
  const path = resolve(root, relativePath);
  if (!path.startsWith(root + sep)) return undefined;
  return isSoundFileName(path.slice(path.lastIndexOf(sep) + 1)) ? path : undefined;
}

export function isSoundFileName(name: string): boolean {
  return !name.startsWith(".") && SOUND_EXTENSIONS.has(extname(name).toLowerCase());
}

export async function listSounds(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true, recursive: true });
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isFile() && isSoundFileName(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

export function pickSound(
  files: readonly string[],
  previous: string | undefined,
  random: () => number,
): string | undefined {
  const candidates = files.length > 1 ? files.filter((file) => file !== previous) : files;
  return candidates[Math.floor(random() * candidates.length)];
}

export function randomDelayMs(minMs: number, maxMs: number, random: () => number): number {
  return Math.round(minMs + random() * (maxMs - minMs));
}

function ffmpegResource(file: string, log: Logger): AudioResource<string> {
  const ffmpeg = spawn(
    "ffmpeg",
    [
      ...["-hide_banner", "-loglevel", "error", "-i", file, "-vn"],
      ...["-af", "loudnorm=I=-16:TP=-1.5:LRA=11", "-ar", "48000", "-ac", "2"],
      ...["-c:a", "libopus", "-b:a", "96k", "-f", "ogg", "pipe:1"],
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  ffmpeg.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-2_000);
  });
  ffmpeg.once("error", (error) => {
    log.error(`failed to start ffmpeg for ${file}`, error);
  });
  ffmpeg.once("close", (code, signal) => {
    if (code !== 0 && signal === null) {
      log.warn(`ffmpeg exited with ${code ?? "?"} for ${file}: ${stderr.trim()}`);
    }
  });
  ffmpeg.stdout.once("close", () => {
    if (ffmpeg.exitCode === null) ffmpeg.kill();
  });
  return createAudioResource(ffmpeg.stdout, { inputType: StreamType.OggOpus, metadata: file });
}

export type PlayResult = "playing" | "busy" | "disconnected";

export interface SoundboardDeps {
  readonly dir: string;
  readonly log: Logger;
  readonly hasListeners: () => boolean;
  readonly settings?: () => SoundboardSettings;
  readonly player?: AudioPlayer;
  readonly createResource?: (file: string) => AudioResource;
  readonly random?: () => number;
}

export class Soundboard {
  readonly #dir: string;
  readonly #log: Logger;
  readonly #hasListeners: () => boolean;
  readonly #settings: () => SoundboardSettings;
  readonly #player: AudioPlayer;
  readonly #createResource: (file: string) => AudioResource;
  readonly #random: () => number;
  #timer: NodeJS.Timeout | undefined;
  #previous: string | undefined;
  #warnedEmpty = false;
  #stopped = false;

  constructor(deps: SoundboardDeps) {
    this.#dir = deps.dir;
    this.#log = deps.log;
    this.#hasListeners = deps.hasListeners;
    this.#settings = deps.settings ?? (() => DEFAULT_SOUNDBOARD_SETTINGS);
    this.#player =
      deps.player ?? createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Stop } });
    this.#createResource = deps.createResource ?? ((file) => ffmpegResource(file, this.#log));
    this.#random = deps.random ?? Math.random;
    this.#player.on("error", (error) => {
      this.#log.error(`playback failed for ${String(error.resource.metadata)}`, error);
    });
  }

  attach(connection: VoiceConnection): void {
    if (this.#stopped) return;
    connection.subscribe(this.#player);
  }

  start(): void {
    this.#schedule();
  }

  reschedule(): void {
    if (this.#timer === undefined) return;
    clearTimeout(this.#timer);
    this.#schedule();
  }

  playNow(file: string, interrupt: boolean): PlayResult {
    if (this.#stopped || this.#player.playable.length === 0) return "disconnected";
    if (!interrupt && this.#player.state.status !== AudioPlayerStatus.Idle) return "busy";
    this.#log.info(`playing ${file} on request`);
    this.#player.play(this.#createResource(file));
    return "playing";
  }

  stopPlayback(): void {
    this.#player.stop(true);
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#player.stop(true);
  }

  #schedule(): void {
    if (this.#stopped) return;
    const { minMinutes, maxMinutes } = this.#settings();
    const delayMs = randomDelayMs(minMinutes * 60_000, maxMinutes * 60_000, this.#random);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#tick()
        .catch((error: unknown) => {
          this.#log.error("random sound tick failed", error);
        })
        .finally(() => {
          this.#schedule();
        });
    }, delayMs);
    this.#timer.unref();
  }

  async #tick(): Promise<void> {
    if (this.#player.state.status !== AudioPlayerStatus.Idle || this.#settings().paused) return;
    if (this.#player.playable.length === 0 || !this.#hasListeners()) return;

    const files = await listSounds(this.#dir);
    if (this.#stopped) return;
    const file = pickSound(files, this.#previous, this.#random);
    if (file === undefined) {
      if (!this.#warnedEmpty) {
        this.#log.info(`no sound files in ${this.#dir}; skipping random sound`);
        this.#warnedEmpty = true;
      }
      return;
    }
    this.#warnedEmpty = false;
    this.#previous = file;
    this.#log.info(`playing ${file}`);
    this.#player.play(this.#createResource(file));
  }
}
