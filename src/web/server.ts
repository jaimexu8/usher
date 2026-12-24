import { randomBytes } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { stat, unlink } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Logger } from "../log.ts";
import { computePeaks } from "./peaks.ts";
import { soundBaseName } from "../voice/naming.ts";
import { MAX_VOLUME, isLoopMode, type MusicState, type QueuedTrack } from "../voice/music.ts";
import {
  readRecordingEnabled,
  saveRecordingEnabled,
  type SettingsStore,
} from "../voice/settings.ts";
import type { VoiceClip, VoiceClipStore } from "../voice/store.ts";
import { MAX_SEARCH_PAGES, YoutubeError, type Youtube } from "../voice/youtube.ts";
import { AllowanceError, type Allowance, type Charge } from "./allowance.ts";
import {
  LoginLimiter,
  SESSION_COOKIE,
  STATE_COOKIE,
  Sessions,
  clearedSessionCookie,
  clearedStateCookie,
  readCookie,
  sessionCookie,
  stateCookie,
  stateMatches,
  type SessionUser,
} from "./auth.ts";
import { OAuthError, type SignIn } from "./discord-oauth.ts";
import { changesAudio, parseEditSpec, type AudioEditor, type EditSpec } from "./edit.ts";
import { SoundError, resolveInside, type SoundLibrary } from "./sounds.ts";
import { VoiceControlError, type VoiceControl } from "./voice-control.ts";

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_JSON_BYTES = 4_096;
const MAX_BULK_JSON_BYTES = 256 * 1024;
const MAX_BULK_ITEMS = 1_000;
const DEFAULT_PAGE = 50;
const MAX_PAGE = 100;

const AUDIO_TYPES: Readonly<Record<string, string>> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".webm": "audio/webm",
};

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy":
    "default-src 'self'; img-src 'self' https://cdn.discordapp.com https://i.ytimg.com data:; media-src 'self'; " +
    "frame-src https://www.youtube-nocookie.com; " +
    "frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "strict-transport-security": "max-age=31536000",
};

interface StaticAsset {
  readonly body: Buffer;
  readonly type: string;
}

function loadAssets(): Map<string, StaticAsset> {
  const dir = join(import.meta.dirname, "public");
  const assets = new Map<string, StaticAsset>();
  const add = (route: string, file: string, type: string) => {
    assets.set(route, { body: readFileSync(join(dir, file)), type });
  };
  add("/", "index.html", "text/html; charset=utf-8");
  add("/login", "login.html", "text/html; charset=utf-8");
  add("/static/app.js", "app.js", "text/javascript; charset=utf-8");
  add("/static/login.js", "login.js", "text/javascript; charset=utf-8");
  add("/static/style.css", "style.css", "text/css; charset=utf-8");
  add("/favicon.ico", "favicon.ico", "image/x-icon");
  add("/favicon.svg", "favicon.svg", "image/svg+xml");
  add("/apple-touch-icon.png", "apple-touch-icon.png", "image/png");
  return assets;
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function send(res: ServerResponse, status: number, body: string | Buffer, type: string): void {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "content-type": type,
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  send(res, status, JSON.stringify(body), "application/json; charset=utf-8");
}

async function readJson(req: IncomingMessage, limit = MAX_JSON_BYTES): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, "body too large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
}

export function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | "invalid" | undefined {
  if (header === undefined) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (match === null) return undefined;
  const [, rawStart = "", rawEnd = ""] = match;
  if (rawStart === "" && rawEnd === "") return "invalid";
  let start: number;
  let end: number;
  if (rawStart === "") {
    start = Math.max(0, size - Number(rawEnd));
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? size - 1 : Math.min(Number(rawEnd), size - 1);
  }
  if (start > end || start >= size) return "invalid";
  return { start, end };
}

async function sendAudio(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  const info = await stat(path).catch(() => undefined);
  if (info?.isFile() !== true) throw new HttpError(404, "audio not found");
  const type = AUDIO_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
  const etag = `"${info.size.toString(36)}-${Math.trunc(info.mtimeMs).toString(36)}"`;
  const headers = {
    ...SECURITY_HEADERS,
    "content-type": type,
    "accept-ranges": "bytes",
    "cache-control": "private, no-cache",
    etag,
  };
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  const range = parseRange(
    req.headers["if-range"] === undefined || req.headers["if-range"] === etag
      ? req.headers.range
      : undefined,
    info.size,
  );
  if (range === "invalid") {
    res.writeHead(416, { ...headers, "content-range": `bytes */${info.size}` });
    res.end();
    return;
  }
  const { start, end } = range ?? { start: 0, end: info.size - 1 };
  res.writeHead(range === undefined ? 200 : 206, {
    ...headers,
    "content-length": end - start + 1,
    ...(range === undefined ? {} : { "content-range": `bytes ${start}-${end}/${info.size}` }),
  });
  if (req.method === "HEAD" || info.size === 0) {
    res.end();
    return;
  }
  await pipeline(createReadStream(path, { start, end }), res).catch(() => undefined);
}

const MEMBER_ROUTES: readonly (readonly [string, RegExp])[] = [
  ["GET", /^\/$/],
  ["GET", /^\/api\/me$/],
  ["POST", /^\/api\/logout$/],
  ["GET", /^\/api\/voice$/],
  ["POST", /^\/api\/soundboard\/play$/],
  ["GET", /^\/api\/sounds$/],
  ["PUT", /^\/api\/sounds$/],
  ["DELETE", /^\/api\/sounds$/],
  ["GET", /^\/api\/sounds\/(?:peaks|audio)$/],
  ["POST", /^\/api\/sounds\/(?:delete|rename|edit|preview)$/],
  ["GET", /^\/api\/previews\/[0-9a-f]{24}$/],
  ["GET", /^\/api\/music(?:\/search)?$/],
  ["POST", /^\/api\/music\/(?:queue|skip|pause|loop|shuffle|volume|seek|previous)$/],
  ["GET", /^\/api\/recordings(?:\/users)?$/],
  ["GET", /^\/api\/recordings\/\d{1,15}(?:\/audio|\/peaks)?$/],
  ["POST", /^\/api\/recordings\/\d{1,15}\/sound$/],
  ["DELETE", /^\/api\/recordings\/\d{1,15}$/],
];

export function memberMayRequest(method: string, path: string): boolean {
  const verb = method === "HEAD" ? "GET" : method;
  return MEMBER_ROUTES.some(([allowed, route]) => allowed === verb && route.test(path));
}

function redirect(res: ServerResponse, location: string, cookies: string[] = []): void {
  res.writeHead(303, {
    ...SECURITY_HEADERS,
    location,
    "cache-control": "no-store",
    ...(cookies.length === 0 ? {} : { "set-cookie": cookies }),
  });
  res.end();
}

function clientKey(req: IncomingMessage): string {
  const forwarded = req.headers["x-forwarded-for"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
  return first !== undefined && first !== "" ? first : (req.socket.remoteAddress ?? "unknown");
}

function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function clipJson(clip: VoiceClip): Record<string, unknown> {
  return {
    id: clip.id,
    userId: clip.userId,
    username: clip.username,
    avatarUrl: clip.avatarUrl ?? null,
    startedAtMs: clip.startedAtMs,
    durationMs: clip.durationMs,
    transcript: clip.transcript ?? null,
    transcriptStatus: clip.transcriptStatus,
    soundFile: clip.soundFile ?? null,
    peaks: clip.peaks ?? null,
    favorite: clip.favorite,
  };
}

async function readList<T>(
  req: IncomingMessage,
  key: string,
  isItem: (value: unknown) => value is T,
): Promise<T[]> {
  const body = await readJson(req, MAX_BULK_JSON_BYTES);
  const list =
    typeof body === "object" && body !== null && key in body
      ? (body as Record<string, unknown>)[key]
      : undefined;
  if (
    !Array.isArray(list) ||
    list.length === 0 ||
    list.length > MAX_BULK_ITEMS ||
    !list.every(isItem)
  ) {
    throw new HttpError(400, `expected "${key}" to be a list of 1 to ${MAX_BULK_ITEMS} items`);
  }
  return list;
}

const isClipId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

function objectBody(body: unknown): Record<string, unknown> {
  return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
}

function queueIdOf(body: unknown): number {
  const { queueId } = objectBody(body);
  if (typeof queueId !== "number" || !Number.isSafeInteger(queueId) || queueId <= 0) {
    throw new HttpError(400, "expected a queueId");
  }
  return queueId;
}

function intParam(value: string | null, min: number, max: number): number | undefined {
  if (value === null || value === "") return undefined;
  if (!/^\d+$/.test(value)) throw new HttpError(400, "invalid number");
  const parsed = Number(value);
  if (parsed < min || parsed > max) throw new HttpError(400, "number out of range");
  return parsed;
}

export interface WebServerDeps {
  readonly signIn: SignIn;
  readonly sessionSecret: string;
  readonly ownerId: string;
  readonly allowance: Allowance;
  readonly clips: VoiceClipStore;
  readonly sounds: SoundLibrary;
  readonly settings: SettingsStore;
  readonly editor: AudioEditor;
  readonly voiceControl?: VoiceControl | undefined;
  readonly youtube: Pick<Youtube, "search" | "resolve">;
  readonly recordingsDir: string;
  readonly timeZone: string;
  readonly log: Logger;
  readonly now?: () => number;
  readonly computePeaks?: (path: string) => Promise<number[]>;
}

export function createWebServer(deps: WebServerDeps): Server {
  const assets = loadAssets();
  const sessions = new Sessions(deps.sessionSecret);
  const limiter = new LoginLimiter();
  const now = deps.now ?? (() => Date.now());
  const { clips, sounds, editor, log } = deps;
  const peaksFor = deps.computePeaks ?? computePeaks;

  const readEdit = async (
    req: IncomingMessage,
    path: string,
  ): Promise<{ spec: EditSpec; durationMs: number }> => {
    const durationMs = await editor.durationMs(path);
    if (durationMs === undefined) throw new HttpError(404, "audio not found or unreadable");
    const spec = parseEditSpec(await readJson(req), durationMs);
    if (typeof spec === "string") throw new HttpError(400, spec);
    return { spec, durationMs };
  };

  const renderFailed = (what: string) => (error: unknown) => {
    log.warn(`${what} failed: ${error instanceof Error ? error.message : String(error)}`);
    throw new HttpError(422, `could not ${what}`);
  };

  const sendPreview = async (res: ServerResponse, path: string, spec: EditSpec) => {
    const preview = await editor.preview(path, spec).catch(renderFailed("render the preview"));
    sendJson(res, 200, { url: `/api/previews/${preview.id}`, durationMs: preview.durationMs });
  };

  const applyEdit = async (req: IncomingMessage, path: string): Promise<number> => {
    const { spec, durationMs } = await readEdit(req, path);
    if (!changesAudio(spec, durationMs)) throw new HttpError(400, "nothing to change");
    return editor.apply(path, spec).catch(renderFailed("edit the audio"));
  };

  const deleteClip = async (clip: VoiceClip): Promise<void> => {
    await unlink(resolveInside(deps.recordingsDir, clip.path)).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
    clips.delete(clip.id);
  };

  const deleteSound = async (path: string): Promise<void> => {
    await sounds.remove(path);
    clips.forgetSound(path);
  };

  const charged = async <T>(charge: Charge | undefined, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      if (charge !== undefined) deps.allowance.refund(charge);
      throw error;
    }
  };

  const spent = (charge: Charge | undefined): string =>
    charge === undefined || charge.cost === 0 ? "" : ` for ${charge.cost} gold`;

  const soundRoom = (userId: string): void => {
    const { owned, cap } = deps.allowance.status(userId, now()).sounds;
    if (owned >= cap) {
      throw new HttpError(
        403,
        `you have ${owned} of ${cap} sounds at your level, delete one to add another`,
      );
    }
  };

  const claimSound = async (path: string, viewer: SessionUser, owner: boolean): Promise<void> => {
    if (!owner) {
      try {
        soundRoom(viewer.id);
      } catch (error) {
        await sounds.remove(path).catch(() => undefined);
        throw error;
      }
    }
    clips.setSoundOwner(path, { userId: viewer.id, username: viewer.username });
  };

  const mayChangeSound = (viewer: SessionUser, owner: boolean, path: string): void => {
    if (owner || clips.soundOwner(path)?.userId === viewer.id) return;
    throw new HttpError(403, "you can only change sounds you added");
  };

  const lookups = new Set<string>();
  const oneLookupAtATime = async <T>(userId: string, run: () => Promise<T>): Promise<T> => {
    if (lookups.has(userId)) {
      throw new HttpError(429, "wait for your last YouTube lookup to finish");
    }
    lookups.add(userId);
    try {
      return await run();
    } finally {
      lookups.delete(userId);
    }
  };

  const mayControlCurrent = (state: MusicState, viewer: SessionUser, owner: boolean): void => {
    const current = state.current;
    if (owner || current === null || current.requestedBy.id === viewer.id) return;
    throw new HttpError(403, `only ${current.requestedBy.username} can rewind or seek this song`);
  };

  const control = (): VoiceControl => {
    if (deps.voiceControl === undefined) {
      throw new HttpError(503, "playing from the site is not set up");
    }
    return deps.voiceControl;
  };

  const clipOr404 = (rawId: string): VoiceClip => {
    const clip = clips.get(Number(rawId));
    if (clip === undefined) throw new HttpError(404, "recording not found");
    return clip;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";
    const read = method === "GET" || method === "HEAD";

    const asset = assets.get(path);
    if (read && asset !== undefined && path !== "/") {
      send(res, 200, asset.body, asset.type);
      return;
    }

    if (read && path === "/auth/discord") {
      const state = randomBytes(16).toString("hex");
      redirect(res, deps.signIn.authorizeUrl(state), [stateCookie(state)]);
      return;
    }

    if (read && path === "/auth/callback") {
      const key = clientKey(req);
      const failed = (message: string) => {
        redirect(res, `/login?${new URLSearchParams({ error: message }).toString()}`, [
          clearedStateCookie(),
        ]);
      };
      if (limiter.blocked(key, now())) {
        failed("Too many sign-in attempts. Try again in 15 minutes.");
        return;
      }
      const code = url.searchParams.get("code");
      const expected = readCookie(req.headers.cookie, STATE_COOKIE);
      if (code === null || !stateMatches(url.searchParams.get("state"), expected)) {
        limiter.fail(key, now());
        failed(
          url.searchParams.get("error") === "access_denied"
            ? "Sign-in was cancelled."
            : "Sign-in expired. Try again.",
        );
        return;
      }
      let user: SessionUser;
      try {
        user = await deps.signIn.signIn(code);
      } catch (error) {
        if (!(error instanceof OAuthError)) throw error;
        limiter.fail(key, now());
        log.warn(`sign-in failed: ${error.message}`);
        failed(`${error.message.charAt(0).toUpperCase()}${error.message.slice(1)}.`);
        return;
      }
      limiter.succeed(key);
      log.info(`${user.username} (${user.id}) signed in`);
      redirect(res, "/", [clearedStateCookie(), sessionCookie(sessions.issue(user, now()))]);
      return;
    }

    const viewer = sessions.verify(readCookie(req.headers.cookie, SESSION_COOKIE), now());
    if (viewer === undefined) {
      if (read && path === "/") {
        redirect(res, "/login");
        return;
      }
      throw new HttpError(401, "not signed in");
    }
    if (!read && !sameOrigin(req)) throw new HttpError(403, "cross-origin request refused");
    const owner = viewer.id === deps.ownerId;
    if (!owner && !memberMayRequest(method, path)) {
      throw new HttpError(403, "only the owner can do that");
    }

    if (read && path === "/" && asset !== undefined) {
      send(res, 200, asset.body, asset.type);
      return;
    }

    if (method === "GET" && path === "/api/me") {
      sendJson(res, 200, {
        user: { id: viewer.id, username: viewer.username, avatarUrl: viewer.avatarUrl ?? null },
        owner,
        status: owner ? null : deps.allowance.status(viewer.id, now()),
      });
      return;
    }

    if (method === "POST" && path === "/api/logout") {
      res.setHeader("set-cookie", clearedSessionCookie());
      sendJson(res, 200, { ok: true });
      return;
    }

    if (path === "/api/voice") {
      const canPlay = deps.voiceControl !== undefined;
      if (method === "GET") {
        sendJson(res, 200, { canPlay, recording: readRecordingEnabled(deps.settings) });
        return;
      }
      if (method === "PUT") {
        const { recording } = objectBody(await readJson(req));
        if (typeof recording !== "boolean") {
          throw new HttpError(400, "recording must be true or false");
        }
        saveRecordingEnabled(deps.settings, recording);
        log.info(`voice recording turned ${recording ? "on" : "off"}`);
        const applied =
          deps.voiceControl === undefined
            ? false
            : await deps.voiceControl.applySettings().then(
                () => true,
                (error: unknown) => {
                  log.warn(`could not tell the bot about recording: ${(error as Error).message}`);
                  return false;
                },
              );
        sendJson(res, 200, { canPlay, recording, applied });
        return;
      }
    }

    if (method === "POST" && (path === "/api/soundboard/play" || path === "/api/soundboard/stop")) {
      if (path === "/api/soundboard/stop") {
        await control().stop();
        sendJson(res, 200, { ok: true });
        return;
      }
      const body = await readJson(req);
      const target =
        typeof body === "object" && body !== null && "path" in body ? body.path : undefined;
      if (!isText(target)) throw new HttpError(400, "expected a sound path");
      const info = await stat(sounds.file(target)).catch(() => undefined);
      if (info?.isFile() !== true) throw new HttpError(404, "sound not found");
      const charge = owner ? undefined : deps.allowance.charge(viewer.id, "play", target, now());
      await charged(charge, () => control().play(target, owner));
      log.info(`${viewer.username} played ${target} in voice${spent(charge)}`);
      sendJson(res, 200, { ok: true, cost: charge?.cost ?? 0 });
      return;
    }

    const previewRoute = /^\/api\/previews\/([0-9a-f]{24})$/.exec(path);
    if (read && previewRoute !== null) {
      const file = editor.previewFile(previewRoute[1] ?? "");
      if (file === undefined) throw new HttpError(404, "preview expired");
      await sendAudio(req, res, file);
      return;
    }

    if (method === "POST" && path === "/api/sounds/preview") {
      const target = url.searchParams.get("path") ?? "";
      mayChangeSound(viewer, owner, target);
      const file = sounds.file(target);
      await sendPreview(res, file, (await readEdit(req, file)).spec);
      return;
    }

    if (method === "POST" && path === "/api/sounds/edit") {
      const target = url.searchParams.get("path") ?? "";
      mayChangeSound(viewer, owner, target);
      await applyEdit(req, sounds.file(target));
      log.info(`${viewer.username} edited sound ${target}`);
      sendJson(res, 200, { path: target });
      return;
    }

    if (method === "POST" && path === "/api/sounds/rename") {
      const body = await readJson(req);
      const { path: from, name } =
        typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
      if (!isText(from) || !isText(name)) throw new HttpError(400, "expected path and name");
      mayChangeSound(viewer, owner, from);
      const renamed = await sounds.rename(from, name);
      if (renamed !== from) {
        clips.renameSound(from, renamed);
        log.info(`${viewer.username} renamed sound ${from} to ${renamed}`);
      }
      sendJson(res, 200, { path: renamed });
      return;
    }

    if (method === "PUT" && path === "/api/sounds/favorite") {
      const body = await readJson(req);
      const { path: target, favorite } =
        typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
      if (!isText(target) || typeof favorite !== "boolean") {
        throw new HttpError(400, "expected path and favorite");
      }
      const info = await stat(sounds.file(target)).catch(() => undefined);
      if (info?.isFile() !== true) throw new HttpError(404, "sound not found");
      clips.setSoundFavorite(target, favorite);
      sendJson(res, 200, { path: target, favorite });
      return;
    }

    if (path === "/api/sounds") {
      if (method === "GET") {
        const favorites = clips.soundFavorites();
        const owners = clips.soundOwners();
        const listed = (await sounds.list()).map((sound) => ({
          ...sound,
          favorite: favorites.has(sound.path),
          addedBy: owners.get(sound.path) ?? null,
        }));
        listed.sort((a, b) => Number(b.favorite) - Number(a.favorite));
        sendJson(res, 200, { sounds: listed });
        return;
      }
      if (method === "PUT") {
        const name = url.searchParams.get("name") ?? "";
        const length = Number(req.headers["content-length"] ?? "0");
        if (length > MAX_UPLOAD_BYTES) throw new HttpError(413, "file is too large");
        if (!owner) soundRoom(viewer.id);
        const saved = await sounds.upload(name, req, MAX_UPLOAD_BYTES);
        await claimSound(saved, viewer, owner);
        log.info(`${viewer.username} uploaded sound ${saved}`);
        sendJson(res, 201, { path: saved });
        return;
      }
      if (method === "DELETE") {
        const target = url.searchParams.get("path") ?? "";
        mayChangeSound(viewer, owner, target);
        await deleteSound(target);
        log.info(`${viewer.username} deleted sound ${target}`);
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    if (method === "POST" && path === "/api/sounds/delete") {
      const paths = await readList(req, "paths", isText);
      for (const target of paths) mayChangeSound(viewer, owner, target);
      let deleted = 0;
      for (const target of paths) {
        try {
          await deleteSound(target);
          deleted += 1;
        } catch (error: unknown) {
          if (!(error instanceof SoundError && error.status === 404)) throw error;
        }
      }
      log.info(`${viewer.username} deleted ${deleted} sounds`);
      sendJson(res, 200, { deleted });
      return;
    }

    if (method === "GET" && path === "/api/sounds/peaks") {
      sendJson(res, 200, { peaks: await sounds.peaks(url.searchParams.get("path") ?? "") });
      return;
    }

    if (read && path === "/api/sounds/audio") {
      await sendAudio(req, res, sounds.file(url.searchParams.get("path") ?? ""));
      return;
    }

    if (method === "GET" && path === "/api/music") {
      const after = intParam(url.searchParams.get("after"), 0, Number.MAX_SAFE_INTEGER);
      sendJson(res, 200, await control().music(after));
      return;
    }

    if (method === "GET" && path === "/api/music/search") {
      const query = url.searchParams.get("q") ?? "";
      const page = intParam(url.searchParams.get("page"), 1, MAX_SEARCH_PAGES) ?? 1;
      sendJson(res, 200, await oneLookupAtATime(viewer.id, () => deps.youtube.search(query, page)));
      return;
    }

    if (method === "POST" && path === "/api/music/queue") {
      const { url: link } = objectBody(await readJson(req));
      if (!isText(link)) throw new HttpError(400, "expected a YouTube link");
      const bot = control();
      const lookup = await oneLookupAtATime(viewer.id, () => deps.youtube.resolve(link));
      const queued = await bot.queueMusic(lookup.tracks, {
        id: viewer.id,
        username: viewer.username,
      });
      const skipped = lookup.skipped + lookup.tracks.length - queued.length;
      log.info(`${viewer.username} queued ${queued.length} track(s) from ${link}`);
      sendJson(res, 200, { queued: queued.length, skipped, first: queued[0] ?? null });
      return;
    }

    if (method === "POST" && path === "/api/music/skip") {
      const queueId = queueIdOf(await readJson(req));
      const bot = control();
      const state = await bot.music();
      const track: QueuedTrack | undefined =
        state.current?.queueId === queueId
          ? state.current
          : state.queue.find((queued) => queued.queueId === queueId);
      if (track === undefined) throw new HttpError(404, "that track is no longer queued");
      const charge =
        owner || track.requestedBy.id === viewer.id
          ? undefined
          : deps.allowance.charge(viewer.id, "skip", track.id, now());
      await charged(charge, () => bot.removeMusic(queueId));
      log.info(
        `${viewer.username} skipped ${track.title} (${track.id}) queued by ${track.requestedBy.username}${spent(charge)}`,
      );
      sendJson(res, 200, { ok: true, cost: charge?.cost ?? 0 });
      return;
    }

    if (method === "POST" && path === "/api/music/pause") {
      const { paused } = objectBody(await readJson(req));
      if (typeof paused !== "boolean") throw new HttpError(400, "paused must be true or false");
      sendJson(res, 200, await control().pauseMusic(paused));
      log.info(`${viewer.username} ${paused ? "paused" : "resumed"} the music`);
      return;
    }

    if (method === "POST" && path === "/api/music/loop") {
      const { mode } = objectBody(await readJson(req));
      if (!isLoopMode(mode)) throw new HttpError(400, "mode must be off, queue, or track");
      sendJson(res, 200, await control().loopMusic(mode));
      log.info(`${viewer.username} set music loop to ${mode}`);
      return;
    }

    if (method === "POST" && path === "/api/music/shuffle") {
      const { shuffle } = objectBody(await readJson(req));
      if (typeof shuffle !== "boolean") throw new HttpError(400, "shuffle must be true or false");
      sendJson(res, 200, await control().shuffleMusic(shuffle));
      log.info(`${viewer.username} turned shuffle ${shuffle ? "on" : "off"}`);
      return;
    }

    if (method === "POST" && path === "/api/music/volume") {
      const { volume } = objectBody(await readJson(req));
      if (
        typeof volume !== "number" ||
        !Number.isSafeInteger(volume) ||
        volume < 0 ||
        volume > MAX_VOLUME
      ) {
        throw new HttpError(400, `volume must be a whole number from 0 to ${MAX_VOLUME}`);
      }
      sendJson(res, 200, await control().musicVolume(volume));
      return;
    }

    if (method === "POST" && path === "/api/music/seek") {
      const { positionMs } = objectBody(await readJson(req));
      if (typeof positionMs !== "number" || !Number.isSafeInteger(positionMs) || positionMs < 0) {
        throw new HttpError(400, "expected a position");
      }
      const bot = control();
      mayControlCurrent(await bot.music(), viewer, owner);
      sendJson(res, 200, await bot.seekMusic(positionMs));
      return;
    }

    if (method === "POST" && path === "/api/music/previous") {
      const bot = control();
      mayControlCurrent(await bot.music(), viewer, owner);
      const { done, state } = await bot.previousMusic();
      log.info(
        `${viewer.username} ${done === "restarted" ? "restarted the song" : "went back a song"}`,
      );
      sendJson(res, 200, state);
      return;
    }

    if (method === "POST" && path === "/api/music/clear") {
      sendJson(res, 200, { cleared: await control().clearMusic() });
      return;
    }

    if (method === "POST" && path === "/api/music/move") {
      const body = await readJson(req);
      const { index } = objectBody(body);
      if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) {
        throw new HttpError(400, "expected an index");
      }
      sendJson(res, 200, await control().moveMusic(queueIdOf(body), index));
      return;
    }

    if (method === "GET" && path === "/api/recordings") {
      const limit = intParam(url.searchParams.get("limit"), 1, MAX_PAGE) ?? DEFAULT_PAGE;
      const user = url.searchParams.get("user") ?? undefined;
      if (user !== undefined && !/^\d{1,20}$/.test(user)) throw new HttpError(400, "invalid user");
      const beforeId = intParam(url.searchParams.get("before"), 1, Number.MAX_SAFE_INTEGER);
      const page = clips.list({ userId: user, favorite: false, beforeId, limit });
      const favorites =
        beforeId === undefined ? clips.list({ userId: user, favorite: true, limit: 1_000 }) : [];
      sendJson(res, 200, {
        favorites: favorites.map(clipJson),
        clips: page.map(clipJson),
        nextBefore: page.length === limit ? (page.at(-1)?.id ?? null) : null,
      });
      return;
    }

    if (method === "POST" && path === "/api/recordings/delete") {
      const ids = await readList(req, "ids", isClipId);
      let deleted = 0;
      for (const id of new Set(ids)) {
        const clip = clips.get(id);
        if (clip === undefined) continue;
        await deleteClip(clip);
        deleted += 1;
      }
      log.info(`deleted ${deleted} recordings`);
      sendJson(res, 200, { deleted });
      return;
    }

    if (method === "GET" && path === "/api/recordings/users") {
      sendJson(res, 200, { users: clips.users() });
      return;
    }

    const clipRoute =
      /^\/api\/recordings\/(\d{1,15})(\/audio|\/sound|\/peaks|\/preview|\/edit|\/favorite)?$/.exec(
        path,
      );
    if (clipRoute !== null) {
      const [, id = "", action] = clipRoute;
      if (method === "PUT" && action === "/favorite") {
        const clip = clipOr404(id);
        const body = await readJson(req);
        const favorite =
          typeof body === "object" && body !== null && "favorite" in body
            ? body.favorite
            : undefined;
        if (typeof favorite !== "boolean")
          throw new HttpError(400, "favorite must be true or false");
        clips.setFavorite(clip.id, favorite);
        sendJson(res, 200, { clip: clipJson(clipOr404(id)) });
        return;
      }
      if (read && action === "/audio") {
        await sendAudio(req, res, resolveInside(deps.recordingsDir, clipOr404(id).path));
        return;
      }
      if (method === "POST" && action === "/sound") {
        const clip = clipOr404(id);
        if (!owner && clip.soundFile !== undefined) {
          throw new HttpError(409, "that recording is already in sounds");
        }
        const source = resolveInside(deps.recordingsDir, clip.path);
        const name = soundBaseName(clip.username, clip.startedAtMs, clip.transcript, deps.timeZone);
        if (!owner) soundRoom(viewer.id);
        const charge = owner
          ? undefined
          : deps.allowance.charge(viewer.id, "add", String(clip.id), now());
        const saved = await charged(charge, async () => {
          const copy = await sounds.addCopy(source, name).catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
              throw new HttpError(404, "recording file is missing");
            }
            throw error;
          });
          await claimSound(copy, viewer, owner);
          return copy;
        });
        clips.setSoundFile(clip.id, saved);
        log.info(
          `${viewer.username} added recording ${clip.id} to sounds as ${saved}${spent(charge)}`,
        );
        sendJson(res, 201, { path: saved, cost: charge?.cost ?? 0 });
        return;
      }
      if (method === "GET" && action === "/peaks") {
        const clip = clipOr404(id);
        if (clip.peaks !== undefined) {
          sendJson(res, 200, { peaks: clip.peaks });
          return;
        }
        const peaks = await peaksFor(resolveInside(deps.recordingsDir, clip.path)).catch(
          (error: unknown) => {
            log.warn(`peaks for recording ${clip.id} failed: ${(error as Error).message}`);
            throw new HttpError(422, "could not read audio levels");
          },
        );
        clips.setPeaks(clip.id, peaks);
        sendJson(res, 200, { peaks });
        return;
      }
      if (method === "POST" && action === "/preview") {
        const file = resolveInside(deps.recordingsDir, clipOr404(id).path);
        await sendPreview(res, file, (await readEdit(req, file)).spec);
        return;
      }
      if (method === "POST" && action === "/edit") {
        const clip = clipOr404(id);
        const durationMs = await applyEdit(req, resolveInside(deps.recordingsDir, clip.path));
        clips.replaceAudio(clip.id, durationMs);
        log.info(`edited recording ${clip.id}`);
        sendJson(res, 200, { clip: clipJson(clipOr404(id)) });
        return;
      }
      if (method === "GET" && action === undefined) {
        sendJson(res, 200, { clip: clipJson(clipOr404(id)) });
        return;
      }
      if (method === "DELETE" && action === undefined) {
        const clip = clipOr404(id);
        if (!owner && clip.soundFile !== undefined) {
          throw new HttpError(403, "recordings already in sounds can't be deleted");
        }
        const charge =
          owner || clip.userId === viewer.id
            ? undefined
            : deps.allowance.charge(viewer.id, "remove", String(clip.id), now());
        await charged(charge, () => deleteClip(clip));
        log.info(`${viewer.username} deleted recording ${clip.id} (${clip.path})${spent(charge)}`);
        sendJson(res, 200, { ok: true, cost: charge?.cost ?? 0 });
        return;
      }
    }

    throw new HttpError(404, "not found");
  };

  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      const status =
        error instanceof HttpError ||
        error instanceof SoundError ||
        error instanceof VoiceControlError ||
        error instanceof YoutubeError ||
        error instanceof AllowanceError
          ? error.status
          : 500;
      if (status === 500) log.error(`${req.method ?? "?"} ${req.url ?? "?"} failed`, error);
      const message = status === 500 ? "internal error" : (error as Error).message;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (!req.readableEnded) res.setHeader("connection", "close");
      sendJson(res, status, { error: message });
    });
  });
}
