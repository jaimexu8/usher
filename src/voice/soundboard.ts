import { extname, resolve, sep } from "node:path";
import { StreamType, createAudioResource, type AudioResource } from "@discordjs/voice";
import type { Logger } from "../log.ts";
import { oggOpusStream } from "./ffmpeg.ts";
import type { VoiceOutput } from "./output.ts";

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

export function soundFilePath(dir: string, relativePath: string): string | undefined {
  const root = resolve(dir);
  const path = resolve(root, relativePath);
  if (!path.startsWith(root + sep)) return undefined;
  return isSoundFileName(path.slice(path.lastIndexOf(sep) + 1)) ? path : undefined;
}

export function isSoundFileName(name: string): boolean {
  return !name.startsWith(".") && SOUND_EXTENSIONS.has(extname(name).toLowerCase());
}

export type PlayResult = "playing" | "busy" | "disconnected";

export interface SoundboardDeps {
  readonly output: Pick<VoiceOutput, "sound" | "ready" | "soundPlaying" | "playSound">;
  readonly log: Logger;
  readonly createResource?: (file: string) => AudioResource;
}

export class Soundboard {
  readonly #output: SoundboardDeps["output"];
  readonly #log: Logger;
  readonly #createResource: (file: string) => AudioResource;
  #stopped = false;

  constructor(deps: SoundboardDeps) {
    this.#output = deps.output;
    this.#log = deps.log;
    this.#createResource =
      deps.createResource ??
      ((file) =>
        createAudioResource(oggOpusStream(file, file, this.#log), {
          inputType: StreamType.OggOpus,
          metadata: file,
        }));
    this.#output.sound.on("error", (error) => {
      this.#log.error(`playback failed for ${String(error.resource.metadata)}`, error);
    });
  }

  playNow(file: string, interrupt: boolean): PlayResult {
    if (this.#stopped || !this.#output.ready()) return "disconnected";
    if (!interrupt && this.#output.soundPlaying()) return "busy";
    this.#log.info(`playing ${file} on request`);
    this.#output.playSound(this.#createResource(file));
    return "playing";
  }

  stopPlayback(): void {
    this.#output.sound.stop(true);
  }

  stop(): void {
    this.#stopped = true;
    this.#output.sound.stop(true);
  }
}
