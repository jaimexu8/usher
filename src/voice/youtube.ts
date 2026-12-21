import { execFile, spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import type { Logger } from "../log.ts";

const execFileAsync = promisify(execFile);

export const MAX_TRACK_MS = 15 * 60_000;
export const MAX_PLAYLIST_TRACKS = 50;
export const SEARCH_RESULTS = 5;
const MAX_TITLE_CHARS = 200;
const MAX_QUERY_CHARS = 200;
const LOOKUP_TIMEOUT_MS = 45_000;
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
}

export class Youtube {
  readonly #log: Logger;
  readonly #run: RunYtDlp;

  constructor(deps: YoutubeDeps) {
    this.#log = deps.log;
    this.#run = deps.run ?? runYtDlp;
  }

  async search(query: string): Promise<YoutubeTrack[]> {
    const cleaned = query
      .replace(/\p{Cc}/gu, " ")
      .trim()
      .slice(0, MAX_QUERY_CHARS);
    if (cleaned === "") throw new YoutubeError(400, "type something to search for");
    const info = await this.#lookup(
      ["--flat-playlist", "-J", `ytsearch${SEARCH_RESULTS}:${cleaned}`],
      "search YouTube",
    );
    return lookupFromInfo(info).tracks;
  }

  async resolve(input: string): Promise<Lookup> {
    const link = parseYoutubeLink(input);
    if (link === undefined)
      throw new YoutubeError(400, "that is not a YouTube video or playlist link");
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
    return lookup;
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

export function streamYoutubeAudio(id: string, log: Logger): Readable {
  if (!VIDEO_ID.test(id)) throw new YoutubeError(400, "invalid video id");
  const child = spawn(
    "yt-dlp",
    [
      ...YT_DLP_BASE_ARGS,
      ...["--quiet", "-f", "bestaudio/best", "--no-playlist", "-o", "-", "--", videoUrl(id)],
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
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
}
