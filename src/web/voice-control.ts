import type { LoopMode, MusicState, QueuedTrack, Requester } from "../voice/music.ts";
import type { YoutubeTrack } from "../voice/youtube.ts";

const REQUEST_TIMEOUT_MS = 5_000;
const LONG_POLL_TIMEOUT_MS = 35_000;

export class VoiceControlError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface VoiceControl {
  play(path: string, interrupt: boolean): Promise<void>;
  stop(): Promise<void>;
  applySettings(): Promise<void>;
  music(after?: number): Promise<MusicState>;
  queueMusic(tracks: readonly YoutubeTrack[], requestedBy: Requester): Promise<QueuedTrack[]>;
  removeMusic(queueId: number): Promise<QueuedTrack>;
  pauseMusic(paused: boolean): Promise<MusicState>;
  clearMusic(): Promise<number>;
  moveMusic(queueId: number, index: number): Promise<MusicState>;
  loopMusic(mode: LoopMode): Promise<MusicState>;
  shuffleMusic(shuffle: boolean): Promise<MusicState>;
  musicVolume(volume: number): Promise<MusicState>;
  seekMusic(positionMs: number): Promise<MusicState>;
  previousMusic(): Promise<{ done: "restarted" | "previous"; state: MusicState }>;
}

export class VoiceControlClient implements VoiceControl {
  readonly #url: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;

  constructor(url: string, token: string, fetchImpl: typeof fetch = fetch) {
    this.#url = url;
    this.#token = token;
    this.#fetch = fetchImpl;
  }

  async play(path: string, interrupt: boolean): Promise<void> {
    await this.#request("/play", { path, interrupt });
  }

  async stop(): Promise<void> {
    await this.#request("/stop", {});
  }

  async applySettings(): Promise<void> {
    await this.#request("/settings", {});
  }

  async music(after?: number): Promise<MusicState> {
    if (after === undefined) return (await this.#request("/music")) as MusicState;
    return (await this.#request(
      `/music?after=${String(after)}`,
      undefined,
      LONG_POLL_TIMEOUT_MS,
    )) as MusicState;
  }

  async queueMusic(
    tracks: readonly YoutubeTrack[],
    requestedBy: Requester,
  ): Promise<QueuedTrack[]> {
    const reply = (await this.#request("/music/queue", { tracks, requestedBy })) as {
      queued: QueuedTrack[];
    };
    return reply.queued;
  }

  async removeMusic(queueId: number): Promise<QueuedTrack> {
    return ((await this.#request("/music/remove", { queueId })) as { removed: QueuedTrack })
      .removed;
  }

  async pauseMusic(paused: boolean): Promise<MusicState> {
    return (await this.#request("/music/pause", { paused })) as MusicState;
  }

  async clearMusic(): Promise<number> {
    return ((await this.#request("/music/clear", {})) as { cleared: number }).cleared;
  }

  async moveMusic(queueId: number, index: number): Promise<MusicState> {
    return (await this.#request("/music/move", { queueId, index })) as MusicState;
  }

  async loopMusic(mode: LoopMode): Promise<MusicState> {
    return (await this.#request("/music/loop", { mode })) as MusicState;
  }

  async shuffleMusic(shuffle: boolean): Promise<MusicState> {
    return (await this.#request("/music/shuffle", { shuffle })) as MusicState;
  }

  async musicVolume(volume: number): Promise<MusicState> {
    return (await this.#request("/music/volume", { volume })) as MusicState;
  }

  async seekMusic(positionMs: number): Promise<MusicState> {
    return (await this.#request("/music/seek", { positionMs })) as MusicState;
  }

  async previousMusic(): Promise<{ done: "restarted" | "previous"; state: MusicState }> {
    return (await this.#request("/music/previous", {})) as {
      done: "restarted" | "previous";
      state: MusicState;
    };
  }

  async #request(route: string, body?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    let response: Response;
    try {
      response = await this.#fetch(new URL(route, this.#url), {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${this.#token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new VoiceControlError(503, "the bot is not reachable");
    }
    const reply = (await response.json().catch(() => ({}))) as { error?: unknown };
    if (response.ok) return reply;
    const message = typeof reply.error === "string" ? reply.error : "the bot refused the request";
    throw new VoiceControlError(response.status === 401 ? 502 : response.status, message);
  }
}
