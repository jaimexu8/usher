import { AudioPlayerStatus, type AudioPlayer, type AudioResource } from "@discordjs/voice";
import type { Logger } from "../log.ts";
import type { YoutubeTrack } from "./youtube.ts";

export const MAX_QUEUE = 200;
export const MAX_HISTORY = 20;
export const MAX_VOLUME = 100;
export const LOOP_MODES = ["off", "queue", "track"] as const;
const EARLY_END_MARGIN_MS = 5_000;
const RESTART_AFTER_MS = 5_000;
const SEEK_END_MARGIN_MS = 1_000;
const VOLUME_CURVE = 1.660964;

export type LoopMode = (typeof LOOP_MODES)[number];
export type TrackStatus = "starting" | "playing" | "paused" | "held";

export interface Requester {
  readonly id: string;
  readonly username: string;
}

export interface QueuedTrack extends YoutubeTrack {
  readonly queueId: number;
  readonly requestedBy: Requester;
}

export interface CurrentTrack extends QueuedTrack {
  readonly positionMs: number;
  readonly status: TrackStatus;
}

export interface MusicState {
  readonly version: number;
  readonly current: CurrentTrack | null;
  readonly paused: boolean;
  readonly loop: LoopMode;
  readonly shuffle: boolean;
  readonly volume: number;
  readonly queue: readonly QueuedTrack[];
  readonly history: readonly QueuedTrack[];
}

export interface PlayOptions {
  readonly startMs: number;
  readonly gain: () => number;
}

export class MusicError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function isLoopMode(value: unknown): value is LoopMode {
  return LOOP_MODES.some((mode) => mode === value);
}

export type MusicPlayerControl = Pick<
  MusicPlayer,
  | "state"
  | "changed"
  | "enqueue"
  | "remove"
  | "setPaused"
  | "clear"
  | "move"
  | "setLoop"
  | "setShuffle"
  | "setVolume"
  | "seek"
  | "previous"
>;

export interface MusicPlayerDeps {
  readonly player: AudioPlayer;
  readonly createResource: (track: QueuedTrack, options: PlayOptions) => AudioResource<QueuedTrack>;
  readonly isConnected: () => boolean;
  readonly prepare?: (id: string) => void;
  readonly random?: () => number;
  readonly firstVersion?: number;
  readonly log: Logger;
}

export class MusicPlayer {
  readonly #player: AudioPlayer;
  readonly #createResource: MusicPlayerDeps["createResource"];
  readonly #isConnected: () => boolean;
  readonly #prepare: (id: string) => void;
  readonly #random: () => number;
  readonly #log: Logger;
  readonly #waiters = new Set<() => void>();
  #queue: QueuedTrack[] = [];
  #history: QueuedTrack[] = [];
  #current: QueuedTrack | undefined;
  #resource: AudioResource<QueuedTrack> | undefined;
  #offsetMs = 0;
  #paused = false;
  #loop: LoopMode = "off";
  #shuffle = false;
  #volume = MAX_VOLUME;
  #nextId = 1;
  #version: number;
  #stopped = false;

  constructor(deps: MusicPlayerDeps) {
    this.#player = deps.player;
    this.#createResource = deps.createResource;
    this.#isConnected = deps.isConnected;
    this.#prepare = deps.prepare ?? (() => undefined);
    this.#random = deps.random ?? Math.random;
    this.#log = deps.log;
    // Starting from the boot time keeps versions increasing across restarts.
    this.#version = deps.firstVersion ?? Date.now();
    this.#player.on("error", (error) => {
      this.#log.warn(`music playback failed: ${error.message}`);
    });
    this.#player.on("stateChange", (oldState, newState) => {
      if (newState.status === AudioPlayerStatus.Playing && this.#paused) {
        this.#player.pause();
      }
      if (
        newState.status === AudioPlayerStatus.Idle &&
        oldState.status !== AudioPlayerStatus.Idle
      ) {
        this.#ended(oldState.resource);
      }
      if (oldState.status !== newState.status) this.#changed();
    });
  }

  state(): MusicState {
    const current = this.#current;
    return {
      version: this.#version,
      current:
        current === undefined
          ? null
          : { ...current, positionMs: this.#position(), status: this.#status() },
      paused: this.#paused,
      loop: this.#loop,
      shuffle: this.#shuffle,
      volume: this.#volume,
      queue: [...this.#queue],
      history: [...this.#history],
    };
  }

  changed(after: number, signal: AbortSignal): Promise<void> {
    if (after !== this.#version || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        this.#waiters.delete(done);
        signal.removeEventListener("abort", done);
        resolve();
      };
      this.#waiters.add(done);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  enqueue(tracks: readonly YoutubeTrack[], requestedBy: Requester): QueuedTrack[] {
    const room = MAX_QUEUE - this.#queue.length;
    if (room <= 0) throw new MusicError(409, `the queue is full (${MAX_QUEUE} tracks)`);
    const added = tracks.slice(0, room).map((track) => ({
      ...track,
      queueId: this.#nextId++,
      requestedBy,
    }));
    for (const track of added) this.#insert(track);
    this.#log.info(`${requestedBy.username} queued ${added.length} track(s)`);
    this.#advance();
    this.#changed();
    return added;
  }

  remove(queueId: number): QueuedTrack | undefined {
    const current = this.#current;
    if (current?.queueId === queueId) {
      this.#detach();
      this.#finished(current, "skipped");
      this.#advance();
      if (this.#current === undefined) this.#player.stop(true);
      this.#changed();
      return current;
    }
    const index = this.#queue.findIndex((track) => track.queueId === queueId);
    if (index === -1) return undefined;
    const [removed] = this.#queue.splice(index, 1);
    this.#changed();
    return removed;
  }

  setPaused(paused: boolean): void {
    this.#paused = paused;
    if (paused) {
      this.#player.pause();
    } else if (!this.#player.unpause()) {
      this.#advance();
    }
    this.#changed();
  }

  clear(): number {
    const count = this.#queue.length;
    this.#queue = [];
    this.#changed();
    return count;
  }

  move(queueId: number, index: number): boolean {
    const from = this.#queue.findIndex((track) => track.queueId === queueId);
    if (from === -1) return false;
    const [track] = this.#queue.splice(from, 1);
    if (track === undefined) return false;
    this.#queue.splice(Math.max(0, Math.min(index, this.#queue.length)), 0, track);
    this.#changed();
    return true;
  }

  setLoop(mode: LoopMode): void {
    this.#loop = mode;
    this.#changed();
  }

  setShuffle(shuffle: boolean): void {
    this.#shuffle = shuffle;
    if (shuffle) {
      for (let i = this.#queue.length - 1; i > 0; i -= 1) {
        const j = Math.floor(this.#random() * (i + 1));
        const a = this.#queue[i];
        const b = this.#queue[j];
        if (a === undefined || b === undefined) continue;
        this.#queue[i] = b;
        this.#queue[j] = a;
      }
    } else {
      this.#queue.sort((a, b) => a.queueId - b.queueId);
    }
    this.#changed();
  }

  setVolume(volume: number): void {
    const next = Math.max(0, Math.min(MAX_VOLUME, Math.round(volume)));
    if (next === this.#volume) return;
    this.#volume = next;
    this.#changed();
  }

  seek(positionMs: number): void {
    const current = this.#current;
    if (current === undefined) throw new MusicError(409, "nothing is playing");
    const target = Math.max(0, Math.min(current.durationMs - SEEK_END_MARGIN_MS, positionMs));
    this.#start(current, Math.round(target));
    this.#changed();
  }

  previous(): "restarted" | "previous" {
    const current = this.#current;
    const last = this.#history[0];
    if (current !== undefined && (last === undefined || this.#position() > RESTART_AFTER_MS)) {
      this.seek(0);
      return "restarted";
    }
    if (last === undefined) throw new MusicError(409, "nothing has played yet");
    this.#history.shift();
    if (current !== undefined) {
      this.#detach();
      this.#queue.unshift(current);
    }
    this.#queue.unshift(last);
    this.#advance();
    if (this.#current === undefined) this.#player.stop(true);
    this.#changed();
    return "previous";
  }

  wake(): void {
    this.#advance();
    this.#changed();
  }

  stop(): void {
    this.#stopped = true;
    this.#detach();
    this.#player.stop(true);
  }

  readonly #gain = (): number => (this.#volume / MAX_VOLUME) ** VOLUME_CURVE;

  #position(): number {
    return this.#current === undefined
      ? 0
      : this.#offsetMs + (this.#resource?.playbackDuration ?? 0);
  }

  #status(): TrackStatus {
    switch (this.#player.state.status) {
      case AudioPlayerStatus.Playing:
        return "playing";
      case AudioPlayerStatus.Paused:
        return "paused";
      case AudioPlayerStatus.AutoPaused:
        return "held";
      default:
        return "starting";
    }
  }

  #insert(track: QueuedTrack, earliest = 0): void {
    if (this.#shuffle) {
      const first = Math.min(earliest, this.#queue.length);
      const index = first + Math.floor(this.#random() * (this.#queue.length - first + 1));
      this.#queue.splice(index, 0, track);
    } else {
      this.#queue.push(track);
    }
  }

  #detach(): void {
    this.#current = undefined;
    this.#resource = undefined;
    this.#offsetMs = 0;
  }

  #finished(track: QueuedTrack, how: "ended" | "skipped" | "failed"): void {
    this.#history = [track, ...this.#history].slice(0, MAX_HISTORY);
    if (this.#loop === "queue" && how !== "failed") this.#insert(track, 1);
  }

  #ended(resource: AudioResource): void {
    const ended = this.#current;
    if (ended === undefined || resource !== this.#resource) return;
    const playedMs = this.#position();
    const failed = resource.playbackDuration === 0;
    this.#detach();
    if (!this.#isConnected() && playedMs < ended.durationMs - EARLY_END_MARGIN_MS) {
      this.#queue.unshift(ended);
    } else if (this.#loop === "track" && !failed) {
      this.#start(ended, 0);
      return;
    } else {
      this.#finished(ended, failed ? "failed" : "ended");
    }
    this.#advance();
  }

  #advance(): void {
    if (this.#stopped || this.#paused || this.#current !== undefined) return;
    if (!this.#isConnected()) return;
    const next = this.#queue.shift();
    if (next === undefined) return;
    this.#log.info(`playing ${next.title} (${next.id}) for ${next.requestedBy.username}`);
    this.#start(next, 0);
  }

  #start(track: QueuedTrack, startMs: number): void {
    this.#current = track;
    this.#offsetMs = startMs;
    try {
      this.#resource = this.#createResource(track, { startMs, gain: this.#gain });
      this.#player.play(this.#resource);
    } catch (error: unknown) {
      this.#log.warn(`could not start ${track.id}: ${(error as Error).message}`);
      this.#detach();
      this.#finished(track, "failed");
      this.#advance();
    }
  }

  #upcoming(): QueuedTrack | undefined {
    if (this.#loop === "track" && this.#current !== undefined) return this.#current;
    return this.#queue[0] ?? (this.#loop === "queue" ? this.#current : undefined);
  }

  #changed(): void {
    this.#version += 1;
    const next = this.#upcoming();
    if (next !== undefined) this.#prepare(next.id);
    for (const wake of [...this.#waiters]) wake();
  }
}
