import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { bearerToken, readBody, tokenMatches } from "../http.ts";
import type { Logger } from "../log.ts";
import {
  MAX_QUEUE,
  MAX_VOLUME,
  MusicError,
  isLoopMode,
  type MusicPlayerControl,
  type Requester,
} from "./music.ts";
import { soundFilePath, type Soundboard } from "./soundboard.ts";
import { MAX_PLAYLIST_TRACKS, MAX_TRACK_MS, isVideoId, type YoutubeTrack } from "./youtube.ts";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_TITLE_CHARS = 200;
const LONG_POLL_MS = 25_000;

export interface VoiceControlOptions {
  readonly host: string;
  readonly port: number;
  readonly token: string;
  readonly soundsDir: string;
  readonly soundboard: Pick<Soundboard, "playNow" | "stopPlayback">;
  readonly music: MusicPlayerControl;
  readonly applySettings: () => void;
  readonly log: Logger;
}

class RequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = JSON.parse((await readBody(req, MAX_BODY_BYTES)).toString("utf8"));
  } catch {
    throw new RequestError(400, "invalid JSON");
  }
  if (typeof body !== "object" || body === null) throw new RequestError(400, "expected an object");
  return body as Record<string, unknown>;
}

async function playRequest(
  body: Record<string, unknown>,
  soundsDir: string,
): Promise<{ path: string; interrupt: boolean } | undefined> {
  const path = typeof body.path === "string" ? soundFilePath(soundsDir, body.path) : undefined;
  if (path === undefined) return undefined;
  const info = await stat(path).catch(() => undefined);
  if (info?.isFile() !== true) return undefined;
  return { path, interrupt: body.interrupt !== false };
}

function parseTrack(value: unknown): YoutubeTrack | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { id, title, channel, durationMs } = value as Record<string, unknown>;
  if (typeof id !== "string" || !isVideoId(id)) return undefined;
  if (typeof title !== "string" || title === "" || title.length > MAX_TITLE_CHARS) return undefined;
  if (channel !== null && (typeof channel !== "string" || channel.length > MAX_TITLE_CHARS)) {
    return undefined;
  }
  if (
    typeof durationMs !== "number" ||
    !Number.isSafeInteger(durationMs) ||
    durationMs <= 0 ||
    durationMs > MAX_TRACK_MS
  ) {
    return undefined;
  }
  return { id, title, channel, durationMs };
}

function parseRequester(value: unknown): Requester | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { id, username } = value as Record<string, unknown>;
  if (typeof id !== "string" || !/^\d{1,20}$/.test(id)) return undefined;
  if (typeof username !== "string" || username === "" || username.length > 64) return undefined;
  return { id, username };
}

function wholeNumber(value: unknown, max: number, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new RequestError(400, `expected ${what}`);
  }
  return value;
}

function queueId(body: Record<string, unknown>): number {
  const id = body.queueId;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    throw new RequestError(400, "expected a queueId");
  }
  return id;
}

export async function startVoiceControl(options: VoiceControlOptions): Promise<Server> {
  const { soundboard, music, log } = options;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const token = bearerToken(req.headers.authorization);
    if (token === undefined || !tokenMatches(token, options.token)) {
      reply(res, 401, { error: "unauthorized" });
      return;
    }
    const url = new URL(req.url ?? "/", "http://control");
    if (req.method === "GET" && url.pathname === "/music") {
      const after = url.searchParams.get("after");
      if (after !== null) {
        if (!/^\d{1,16}$/.test(after)) throw new RequestError(400, "invalid version");
        const gone = new AbortController();
        res.once("close", () => {
          gone.abort();
        });
        await music.changed(
          Number(after),
          AbortSignal.any([gone.signal, AbortSignal.timeout(LONG_POLL_MS)]),
        );
        if (gone.signal.aborted) return;
      }
      reply(res, 200, music.state());
      return;
    }
    if (req.method !== "POST") {
      reply(res, 404, { error: "not found" });
      return;
    }
    switch (url.pathname) {
      case "/play": {
        const request = await playRequest(await readObject(req), options.soundsDir);
        if (request === undefined) {
          reply(res, 404, { error: "sound not found" });
          return;
        }
        const result = soundboard.playNow(request.path, request.interrupt);
        if (result === "disconnected") {
          reply(res, 409, { error: "the bot is not connected to voice right now" });
        } else if (result === "busy") {
          reply(res, 409, { error: "another sound is playing in voice, try again when it ends" });
        } else {
          reply(res, 200, { ok: true });
        }
        return;
      }
      case "/stop":
        soundboard.stopPlayback();
        reply(res, 200, { ok: true });
        return;
      case "/settings":
        options.applySettings();
        reply(res, 200, { ok: true });
        return;
      case "/music/queue": {
        const body = await readObject(req);
        const requester = parseRequester(body.requestedBy);
        const rawTracks = body.tracks;
        if (
          requester === undefined ||
          !Array.isArray(rawTracks) ||
          rawTracks.length === 0 ||
          rawTracks.length > Math.max(MAX_PLAYLIST_TRACKS, MAX_QUEUE)
        ) {
          throw new RequestError(400, "expected tracks and requestedBy");
        }
        const tracks = rawTracks.map(parseTrack);
        if (!tracks.every((track) => track !== undefined)) {
          throw new RequestError(400, "invalid track");
        }
        reply(res, 200, { queued: music.enqueue(tracks, requester) });
        return;
      }
      case "/music/remove": {
        const removed = music.remove(queueId(await readObject(req)));
        if (removed === undefined) throw new RequestError(404, "that track is no longer queued");
        reply(res, 200, { removed });
        return;
      }
      case "/music/pause": {
        const { paused } = await readObject(req);
        if (typeof paused !== "boolean")
          throw new RequestError(400, "paused must be true or false");
        music.setPaused(paused);
        reply(res, 200, music.state());
        return;
      }
      case "/music/clear":
        reply(res, 200, { cleared: music.clear() });
        return;
      case "/music/move": {
        const body = await readObject(req);
        const id = queueId(body);
        const index = wholeNumber(body.index, MAX_QUEUE, "an index");
        if (!music.move(id, index)) throw new RequestError(404, "that track is no longer queued");
        reply(res, 200, music.state());
        return;
      }
      case "/music/loop": {
        const { mode } = await readObject(req);
        if (!isLoopMode(mode)) throw new RequestError(400, "mode must be off, queue, or track");
        music.setLoop(mode);
        reply(res, 200, music.state());
        return;
      }
      case "/music/shuffle": {
        const { shuffle } = await readObject(req);
        if (typeof shuffle !== "boolean") {
          throw new RequestError(400, "shuffle must be true or false");
        }
        music.setShuffle(shuffle);
        reply(res, 200, music.state());
        return;
      }
      case "/music/volume": {
        music.setVolume(wholeNumber((await readObject(req)).volume, MAX_VOLUME, "a volume"));
        reply(res, 200, music.state());
        return;
      }
      case "/music/seek": {
        const body = await readObject(req);
        music.seek(wholeNumber(body.positionMs, MAX_TRACK_MS, "a position"));
        reply(res, 200, music.state());
        return;
      }
      case "/music/previous": {
        const done = music.previous();
        reply(res, 200, { done, state: music.state() });
        return;
      }
      default:
        reply(res, 404, { error: "not found" });
    }
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (error instanceof RequestError || error instanceof MusicError) {
        if (!res.headersSent) reply(res, error.status, { error: error.message });
        return;
      }
      log.error("voice control request failed", error);
      if (!res.headersSent) reply(res, 500, { error: "internal error" });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  log.info(`listening on http://${options.host}:${String(options.port)}`);
  return server;
}
