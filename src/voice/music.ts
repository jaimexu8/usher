import { AudioPlayerStatus, type AudioPlayer, type AudioResource } from "@discordjs/voice";
import type { Logger } from "../log.ts";
import type { YoutubeTrack } from "./youtube.ts";

export const MAX_QUEUE = 200;
const EARLY_END_MARGIN_MS = 5_000;

export interface Requester {
  readonly id: string;
  readonly username: string;
}

export interface QueuedTrack extends YoutubeTrack {
  readonly queueId: number;
  readonly requestedBy: Requester;
}

export interface MusicState {
  readonly current: (QueuedTrack & { readonly positionMs: number }) | null;
  readonly paused: boolean;
  readonly queue: readonly QueuedTrack[];
}

export class MusicError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type MusicPlayerControl = Pick<
  MusicPlayer,
  "state" | "enqueue" | "remove" | "setPaused" | "clear" | "move"
>;

export interface MusicPlayerDeps {
  readonly player: AudioPlayer;
  readonly createResource: (track: QueuedTrack) => AudioResource<QueuedTrack>;
  readonly isConnected: () => boolean;
  readonly log: Logger;
}

export class MusicPlayer {
  readonly #player: AudioPlayer;
  readonly #createResource: (track: QueuedTrack) => AudioResource<QueuedTrack>;
  readonly #isConnected: () => boolean;
  readonly #log: Logger;
  #queue: QueuedTrack[] = [];
  #current: QueuedTrack | undefined;
  #resource: AudioResource<QueuedTrack> | undefined;
  #paused = false;
  #nextId = 1;
  #stopped = false;

  constructor(deps: MusicPlayerDeps) {
    this.#player = deps.player;
    this.#createResource = deps.createResource;
    this.#isConnected = deps.isConnected;
    this.#log = deps.log;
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
        this.#ended(oldState.resource.playbackDuration);
      }
    });
  }

  state(): MusicState {
    const current = this.#current;
    return {
      current:
        current === undefined
          ? null
          : { ...current, positionMs: this.#resource?.playbackDuration ?? 0 },
      paused: this.#paused,
      queue: [...this.#queue],
    };
  }

  enqueue(tracks: readonly YoutubeTrack[], requestedBy: Requester): QueuedTrack[] {
    const room = MAX_QUEUE - this.#queue.length;
    if (room <= 0) throw new MusicError(409, `the queue is full (${MAX_QUEUE} tracks)`);
    const added = tracks.slice(0, room).map((track) => ({
      ...track,
      queueId: this.#nextId++,
      requestedBy,
    }));
    this.#queue.push(...added);
    this.#log.info(`${requestedBy.username} queued ${added.length} track(s)`);
    this.#advance();
    return added;
  }

  remove(queueId: number): QueuedTrack | undefined {
    const current = this.#current;
    if (current?.queueId === queueId) {
      this.#current = undefined;
      this.#resource = undefined;
      this.#player.stop(true);
      this.#advance();
      return current;
    }
    const index = this.#queue.findIndex((track) => track.queueId === queueId);
    if (index === -1) return undefined;
    const [removed] = this.#queue.splice(index, 1);
    return removed;
  }

  setPaused(paused: boolean): void {
    this.#paused = paused;
    if (paused) {
      this.#player.pause();
    } else if (!this.#player.unpause()) {
      this.#advance();
    }
  }

  clear(): number {
    const count = this.#queue.length;
    this.#queue = [];
    return count;
  }

  move(queueId: number, index: number): boolean {
    const from = this.#queue.findIndex((track) => track.queueId === queueId);
    if (from === -1) return false;
    const [track] = this.#queue.splice(from, 1);
    if (track === undefined) return false;
    this.#queue.splice(Math.max(0, Math.min(index, this.#queue.length)), 0, track);
    return true;
  }

  wake(): void {
    this.#advance();
  }

  stop(): void {
    this.#stopped = true;
    this.#current = undefined;
    this.#resource = undefined;
    this.#player.stop(true);
  }

  #ended(playedMs: number): void {
    const ended = this.#current;
    this.#current = undefined;
    this.#resource = undefined;
    if (
      ended !== undefined &&
      !this.#isConnected() &&
      playedMs < ended.durationMs - EARLY_END_MARGIN_MS
    ) {
      this.#queue.unshift(ended);
    }
    this.#advance();
  }

  #advance(): void {
    if (this.#stopped || this.#paused || this.#current !== undefined) return;
    if (!this.#isConnected()) return;
    const next = this.#queue.shift();
    if (next === undefined) return;
    this.#current = next;
    this.#log.info(`playing ${next.title} (${next.id}) for ${next.requestedBy.username}`);
    try {
      this.#resource = this.#createResource(next);
      this.#player.play(this.#resource);
    } catch (error: unknown) {
      this.#log.warn(`could not start ${next.id}: ${(error as Error).message}`);
      this.#current = undefined;
      this.#resource = undefined;
      this.#advance();
    }
  }
}
