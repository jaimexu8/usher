import { execFile, spawn } from "node:child_process";
import { PassThrough, type Readable } from "node:stream";
import { promisify } from "node:util";
import type { Logger } from "../log.ts";

const execFileAsync = promisify(execFile);

export const MAX_TRACK_MS = 15 * 60_000;
export const MAX_PLAYLIST_TRACKS = 50;
export const SEARCH_PAGE_SIZE = 20;
export const MAX_SEARCH_PAGES = 5;
const MAX_DESCRIPTION_CHARS = 200;
const MAX_TITLE_CHARS = 200;
const MAX_QUERY_CHARS = 200;
const LOOKUP_TIMEOUT_MS = 45_000;
const KNOWN_TTL_MS = 60 * 60_000;
const MAX_KNOWN = 500;
const PREPARED_TTL_MS = 60 * 60_000;
const MAX_PREPARED = 8;
const AUDIO_FORMAT = "bestaudio/best";
const BULKY_INFO_KEYS = [
  "thumbnails",
  "automatic_captions",
  "subtitles",
  "heatmap",
  "requested_formats",
  "requested_downloads",
];
const YT_DLP_BASE_ARGS = [
  "--ignore-config",
  "--no-cache-dir",
  "--no-warnings",
  "--js-runtimes",
  "node",
];

const VIDEO_ID = /^[\w-]{11}$/;
const LIST_ID = /^[\w-]{10,64}$/;
const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "www.youtu.be",
]);

export class YoutubeError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface YoutubeTrack {
  readonly id: string;
  readonly title: string;
  readonly channel: string | null;
  readonly durationMs: number;
}

export interface SearchResult {
  readonly id: string;
  readonly title: string;
  readonly channel: string | null;
  readonly verified: boolean;
  readonly durationMs: number | null;
  readonly views: number | null;
  readonly description: string | null;
  readonly blocked: "live" | "long" | "unknown" | null;
}

export interface SearchPage {
  readonly results: SearchResult[];
  readonly nextPage: number | null;
}

export type YoutubeLink =
  | { readonly kind: "video"; readonly id: string }
  | { readonly kind: "playlist"; readonly list: string };

export function isVideoId(value: string): boolean {
  return VIDEO_ID.test(value);
}

export function videoUrl(id: string): string {
  return `https://www.youtube.com/watch?v=${id}`;
}

export function parseYoutubeLink(input: string): YoutubeLink | undefined {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  if (!YOUTUBE_HOSTS.has(url.hostname.toLowerCase())) return undefined;
  const segments = url.pathname.split("/").filter((segment) => segment !== "");
  const video = (id: string | undefined): YoutubeLink | undefined =>
    id !== undefined && VIDEO_ID.test(id) ? { kind: "video", id } : undefined;
  if (url.hostname.toLowerCase().endsWith("youtu.be")) return video(segments[0]);
  const v = url.searchParams.get("v");
  if (segments[0] === "watch" && v !== null) return video(v);
  if (["shorts", "live", "embed"].includes(segments[0] ?? "")) return video(segments[1]);
  const list = url.searchParams.get("list");
  if (segments[0] === "playlist" && list !== null && LIST_ID.test(list)) {
    return { kind: "playlist", list };
  }
  return undefined;
}

export interface Lookup {
  readonly tracks: YoutubeTrack[];
  readonly skipped: number;
}

function trackFromEntry(entry: unknown): YoutubeTrack | "skip" | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const info = entry as Record<string, unknown>;
  const { id, title, duration, channel, uploader } = info;
  if (typeof id !== "string" || !VIDEO_ID.test(id)) return undefined;
  if (info.live_status === "is_live" || info.live_status === "is_upcoming") return "skip";
  if (typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0) return "skip";
  const durationMs = Math.round(duration * 1_000);
  if (durationMs > MAX_TRACK_MS) return "skip";
  const name =
    typeof channel === "string" ? channel : typeof uploader === "string" ? uploader : null;
  return {
    id,
    title: (typeof title === "string" && title.trim() !== "" ? title.trim() : id).slice(
      0,
      MAX_TITLE_CHARS,
    ),
    channel: name,
    durationMs,
  };
}

function searchResultFromEntry(entry: unknown): SearchResult | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const info = entry as Record<string, unknown>;
  const { id, title, duration, view_count: views, description } = info;
  if (typeof id !== "string" || !VIDEO_ID.test(id)) return undefined;
  const durationMs =
    typeof duration === "number" && Number.isFinite(duration) && duration > 0
      ? Math.round(duration * 1_000)
      : null;
  const live = info.live_status === "is_live" || info.live_status === "is_upcoming";
  const name =
    typeof info.channel === "string"
      ? info.channel
      : typeof info.uploader === "string"
        ? info.uploader
        : null;
  return {
    id,
    title: (typeof title === "string" && title.trim() !== "" ? title.trim() : id).slice(
      0,
      MAX_TITLE_CHARS,
    ),
    channel: name,
    verified: info.channel_is_verified === true,
    durationMs,
    views: typeof views === "number" && Number.isSafeInteger(views) ? views : null,
    description:
      typeof description === "string" && description.trim() !== ""
        ? description.trim().slice(0, MAX_DESCRIPTION_CHARS)
        : null,
    blocked: live
      ? "live"
      : durationMs === null
        ? "unknown"
        : durationMs > MAX_TRACK_MS
          ? "long"
          : null,
  };
}

export function searchPageFromInfo(info: unknown, page: number): SearchPage {
  const entries =
    typeof info === "object" &&
    info !== null &&
    Array.isArray((info as { entries?: unknown }).entries)
      ? (info as { entries: unknown[] }).entries
      : [];
  return {
    results: entries.map(searchResultFromEntry).filter((result) => result !== undefined),
    nextPage: entries.length >= SEARCH_PAGE_SIZE && page < MAX_SEARCH_PAGES ? page + 1 : null,
  };
}

export function lookupFromInfo(info: unknown): Lookup {
  const entries =
    typeof info === "object" &&
    info !== null &&
    Array.isArray((info as { entries?: unknown }).entries)
      ? (info as { entries: unknown[] }).entries
      : [info];
  const tracks: YoutubeTrack[] = [];
  let skipped = 0;
  for (const entry of entries) {
    const track = trackFromEntry(entry);
    if (track === "skip") skipped += 1;
    else if (track !== undefined) tracks.push(track);
  }
  return { tracks, skipped };
}

export type RunYtDlp = (args: readonly string[]) => Promise<string>;

const runYtDlp: RunYtDlp = async (args) => {
  try {
    const { stdout } = await execFileAsync("yt-dlp", [...YT_DLP_BASE_ARGS, ...args], {
      timeout: LOOKUP_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
    });
    return stdout;
  } catch (error: unknown) {
    const stderr = (error as { stderr?: unknown }).stderr;
    const detail = typeof stderr === "string" ? stderr.trim().split("\n").at(-1) : undefined;
    throw new Error(detail ?? (error as Error).message);
  }
};

export interface YoutubeDeps {
  readonly log: Logger;
  readonly run?: RunYtDlp;
  readonly now?: () => number;
}

export class Youtube {
  readonly #log: Logger;
  readonly #run: RunYtDlp;
  readonly #now: () => number;
  readonly #known = new Map<string, { readonly track: YoutubeTrack; readonly at: number }>();

  constructor(deps: YoutubeDeps) {
    this.#log = deps.log;
    this.#run = deps.run ?? runYtDlp;
    this.#now = deps.now ?? (() => Date.now());
  }

  async search(query: string, page = 1): Promise<SearchPage> {
    const cleaned = query
      .replace(/\p{Cc}/gu, " ")
      .trim()
      .slice(0, MAX_QUERY_CHARS);
    if (cleaned === "") throw new YoutubeError(400, "type something to search for");
    if (!Number.isSafeInteger(page) || page < 1 || page > MAX_SEARCH_PAGES) {
      throw new YoutubeError(400, `page must be from 1 to ${MAX_SEARCH_PAGES}`);
    }
    const last = page * SEARCH_PAGE_SIZE;
    const range = page === 1 ? [] : ["--playlist-items", `${last - SEARCH_PAGE_SIZE + 1}:${last}`];
    const info = await this.#lookup(
      ["--flat-playlist", "-J", ...range, `ytsearch${last}:${cleaned}`],
      "search YouTube",
    );
    this.#remember(lookupFromInfo(info).tracks);
    return searchPageFromInfo(info, page);
  }

  async resolve(input: string): Promise<Lookup> {
    const link = parseYoutubeLink(input);
    if (link === undefined)
      throw new YoutubeError(400, "that is not a YouTube video or playlist link");
    const known = link.kind === "video" ? this.#known.get(link.id) : undefined;
    if (known !== undefined && this.#now() - known.at < KNOWN_TTL_MS) {
      return { tracks: [known.track], skipped: 0 };
    }
    const args =
      link.kind === "video"
        ? ["--flat-playlist", "-J", "--no-playlist", "--", videoUrl(link.id)]
        : [
            ...["--flat-playlist", "-J", "--playlist-items", `1:${MAX_PLAYLIST_TRACKS}`, "--"],
            `https://www.youtube.com/playlist?list=${link.list}`,
          ];
    const lookup = lookupFromInfo(await this.#lookup(args, "read that link"));
    if (lookup.tracks.length === 0) {
      throw new YoutubeError(
        422,
        lookup.skipped > 0
          ? "nothing playable there: live streams and videos over 15 minutes are not allowed"
          : "nothing playable at that link",
      );
    }
    this.#remember(lookup.tracks);
    return lookup;
  }

  #remember(tracks: YoutubeTrack[]): YoutubeTrack[] {
    const at = this.#now();
    for (const track of tracks) {
      this.#known.delete(track.id);
      this.#known.set(track.id, { track, at });
    }
    for (const id of this.#known.keys()) {
      if (this.#known.size <= MAX_KNOWN) break;
      this.#known.delete(id);
    }
    return tracks;
  }

  async #lookup(args: readonly string[], what: string): Promise<unknown> {
    let stdout: string;
    try {
      stdout = await this.#run(args);
    } catch (error: unknown) {
      this.#log.warn(`yt-dlp could not ${what}: ${(error as Error).message}`);
      throw new YoutubeError(502, `could not ${what}`);
    }
    try {
      return JSON.parse(stdout);
    } catch {
      this.#log.warn(`yt-dlp returned unreadable output when asked to ${what}`);
      throw new YoutubeError(502, `could not ${what}`);
    }
  }
}

export function trimInfo(stdout: string, id: string): string | undefined {
  let info: unknown;
  try {
    info = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (typeof info !== "object" || info === null) return undefined;
  const record = info as Record<string, unknown>;
  if (record.id !== id || !Array.isArray(record.formats)) return undefined;
  const chosen = record.formats.filter(
    (format: unknown) =>
      typeof format === "object" &&
      format !== null &&
      (format as { format_id?: unknown }).format_id === record.format_id,
  );
  if (chosen.length === 0) return undefined;
  const trimmed = Object.fromEntries(
    Object.entries({ ...record, formats: chosen }).filter(
      ([key]) => !BULKY_INFO_KEYS.includes(key),
    ),
  );
  return JSON.stringify(trimmed);
}

export type DownloadAudio = (info: string, id: string, log: Logger) => Readable;

const downloadAudio: DownloadAudio = (info, id, log) => {
  const child = spawn(
    "yt-dlp",
    [...YT_DLP_BASE_ARGS, "--quiet", "--load-info-json", "-", "-f", AUDIO_FORMAT, "-o", "-"],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  child.stdin.on("error", () => undefined);
  child.stdin.end(info);
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-2_000);
  });
  child.once("error", (error) => {
    log.error(`failed to start yt-dlp for ${id}`, error);
  });
  let abandoned = false;
  child.once("close", (code, signal) => {
    if (code !== 0 && signal === null && !abandoned) {
      log.warn(`yt-dlp exited with ${code ?? "?"} for ${id}: ${stderr.trim()}`);
    }
  });
  child.stdout.once("close", () => {
    abandoned = !child.stdout.readableEnded;
    if (child.exitCode === null) child.kill();
  });
  return child.stdout;
};

export interface YoutubeAudioDeps {
  readonly log: Logger;
  readonly run?: RunYtDlp;
  readonly download?: DownloadAudio;
  readonly now?: () => number;
}

export class YoutubeAudio {
  readonly #log: Logger;
  readonly #run: RunYtDlp;
  readonly #download: DownloadAudio;
  readonly #now: () => number;
  readonly #prepared = new Map<
    string,
    { readonly at: number; readonly info: Promise<string | undefined> }
  >();

  constructor(deps: YoutubeAudioDeps) {
    this.#log = deps.log;
    this.#run = deps.run ?? runYtDlp;
    this.#download = deps.download ?? downloadAudio;
    this.#now = deps.now ?? (() => Date.now());
  }

  prepare(id: string): void {
    if (VIDEO_ID.test(id)) void this.#info(id);
  }

  stream(id: string): Readable {
    if (!VIDEO_ID.test(id)) throw new YoutubeError(400, "invalid video id");
    const out = new PassThrough();
    void this.#info(id).then((info) => {
      if (out.destroyed) return;
      if (info === undefined) {
        out.destroy(new Error(`could not read video ${id}`));
        return;
      }
      const audio = this.#download(info, id, this.#log);
      audio.once("error", (error) => out.destroy(error));
      out.once("close", () => audio.destroy());
      audio.pipe(out);
    });
    return out;
  }

  #info(id: string): Promise<string | undefined> {
    const now = this.#now();
    const cached = this.#prepared.get(id);
    if (cached !== undefined && now - cached.at < PREPARED_TTL_MS) return cached.info;
    const info = this.#extract(id).then((value) => {
      if (value === undefined && this.#prepared.get(id)?.info === info) this.#prepared.delete(id);
      return value;
    });
    this.#prepared.delete(id);
    this.#prepared.set(id, { at: now, info });
    for (const key of this.#prepared.keys()) {
      if (this.#prepared.size <= MAX_PREPARED) break;
      this.#prepared.delete(key);
    }
    return info;
  }

  async #extract(id: string): Promise<string | undefined> {
    try {
      const stdout = await this.#run([
        "-J",
        "-f",
        AUDIO_FORMAT,
        "--no-playlist",
        "--",
        videoUrl(id),
      ]);
      const info = trimInfo(stdout, id);
      if (info === undefined) this.#log.warn(`yt-dlp gave no playable format for ${id}`);
      return info;
    } catch (error: unknown) {
      this.#log.warn(`yt-dlp could not read ${id}: ${(error as Error).message}`);
      return undefined;
    }
  }
}
