import { spawn } from "node:child_process";

export const PEAK_BUCKETS = 96;
const SAMPLE_RATE = 8_000;
const FLOOR_DB = -55;
const CEILING_DB = -8;
const MAX_CONCURRENT = 3;

export function levelsFromSamples(samples: Int16Array, buckets = PEAK_BUCKETS): number[] {
  const levels: number[] = [];
  for (let bucket = 0; bucket < buckets; bucket++) {
    const start = Math.floor((bucket * samples.length) / buckets);
    const end = Math.max(start + 1, Math.floor(((bucket + 1) * samples.length) / buckets));
    let sum = 0;
    let count = 0;
    for (let i = start; i < end && i < samples.length; i++) {
      const value = (samples[i] ?? 0) / 32_768;
      sum += value * value;
      count += 1;
    }
    const rms = count === 0 ? 0 : Math.sqrt(sum / count);
    const db = rms === 0 ? -Infinity : 20 * Math.log10(rms);
    const level = (db - FLOOR_DB) / (CEILING_DB - FLOOR_DB);
    levels.push(Math.round(Math.min(1, Math.max(0, level)) * 100));
  }
  return levels;
}

function decodeMono(path: string): Promise<Int16Array> {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(
      "ffmpeg",
      ["-v", "error", "-i", path, "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "s16le", "pipe:1"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const chunks: Buffer[] = [];
    let stderr = "";
    ffmpeg.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    ffmpeg.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-1_000);
    });
    ffmpeg.once("error", reject);
    ffmpeg.once("close", (code) => {
      const pcm = Buffer.concat(chunks);
      if (code !== 0 && pcm.length === 0) {
        reject(new Error(`ffmpeg exited with ${code ?? "?"}: ${stderr.trim()}`));
        return;
      }
      const aligned = Buffer.from(pcm.subarray(0, pcm.length - (pcm.length % 2)));
      resolve(new Int16Array(aligned.buffer, aligned.byteOffset, aligned.length / 2));
    });
  });
}

let running = 0;
const waiting: (() => void)[] = [];

async function withSlot<T>(task: () => Promise<T>): Promise<T> {
  if (running >= MAX_CONCURRENT) {
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  running += 1;
  try {
    return await task();
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}

export function computePeaks(path: string): Promise<number[]> {
  return withSlot(async () => levelsFromSamples(await decodeMono(path)));
}
