import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import type { Logger } from "../log.ts";

export interface StreamOptions {
  readonly startMs?: number;
  readonly volume?: number;
}

export function oggOpusStream(
  input: string | Readable,
  label: string,
  log: Logger,
  options: StreamOptions = {},
): Readable {
  const { startMs = 0, volume = 100 } = options;
  const filters = ["loudnorm=I=-16:TP=-1.5:LRA=11"];
  if (volume !== 100) filters.push(`volume=${(volume / 100).toFixed(2)}`);
  const ffmpeg = spawn(
    "ffmpeg",
    [
      ...["-hide_banner", "-loglevel", "error"],
      ...(startMs > 0 ? ["-ss", (startMs / 1000).toFixed(3)] : []),
      ...["-i", typeof input === "string" ? input : "pipe:0", "-vn"],
      ...["-af", filters.join(","), "-ar", "48000", "-ac", "2"],
      ...["-c:a", "libopus", "-b:a", "96k", "-f", "ogg", "pipe:1"],
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  ffmpeg.stdin.on("error", () => undefined);
  if (typeof input === "string") {
    ffmpeg.stdin.end();
  } else {
    input.on("error", (error) => {
      log.warn(`audio input for ${label} failed: ${error.message}`);
      ffmpeg.stdin.destroy();
    });
    input.pipe(ffmpeg.stdin);
    ffmpeg.once("close", () => {
      input.destroy();
    });
  }
  let stderr = "";
  ffmpeg.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-2_000);
  });
  ffmpeg.once("error", (error) => {
    log.error(`failed to start ffmpeg for ${label}`, error);
  });
  let abandoned = false;
  ffmpeg.once("close", (code, signal) => {
    if (code !== 0 && signal === null && !abandoned) {
      log.warn(`ffmpeg exited with ${code ?? "?"} for ${label}: ${stderr.trim()}`);
    }
  });
  ffmpeg.stdout.once("close", () => {
    abandoned = !ffmpeg.stdout.readableEnded;
    if (ffmpeg.exitCode === null) ffmpeg.kill();
  });
  return ffmpeg.stdout;
}
