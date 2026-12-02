import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { escapeMarkdown } from "discord.js";
import type { Logger } from "../log.ts";
import type { Player } from "./server.ts";

export interface TpsSample {
  tps1m: number;
  tps5m: number;
  tps15m: number;
}

export interface WorldEntitySummary {
  world: string;
  ticking: number;
  nonTicking: number;
  top: string[];
}

export interface LagReport {
  tps: TpsSample;
  players: readonly Player[];
  healthUrl: string | undefined;
  profilerUrl: string | undefined;
  worlds: WorldEntitySummary[];
}

interface SparkActivityEntry {
  time?: unknown;
  type?: unknown;
  data?: {
    type?: unknown;
    value?: unknown;
  };
}

const DEFAULT_WORLDS = [
  "minecraft:overworld",
  "minecraft:the_nether",
  "minecraft:the_end",
  "minecraft:creative",
];

const SPARK_POLL_INTERVAL_MS = 1_000;
const SPARK_WAIT_TIMEOUT_MS = 12_000;
const CLOCK_SKEW_MS = 5_000;

export function parseTps(output: string): TpsSample | undefined {
  const match =
    /TPS from last 1m, 5m, 15m:\s*\*?(\d+(?:\.\d+)?),\s*\*?(\d+(?:\.\d+)?),\s*\*?(\d+(?:\.\d+)?)/i.exec(
      output,
    );
  if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) {
    return undefined;
  }
  const tps1m = Number(match[1]);
  const tps5m = Number(match[2]);
  const tps15m = Number(match[3]);
  if (!Number.isFinite(tps1m) || !Number.isFinite(tps5m) || !Number.isFinite(tps15m)) {
    return undefined;
  }
  return { tps1m, tps5m, tps15m };
}

export function parseWorldEntities(
  world: string,
  output: string,
  limit = 5,
): WorldEntitySummary | undefined {
  const totals = /Total Ticking:\s*(\d+),\s*Total Non-Ticking:\s*(\d+)/i.exec(output);
  if (totals?.[1] === undefined || totals[2] === undefined) return undefined;
  const ticking = Number(totals[1]);
  const nonTicking = Number(totals[2]);
  if (ticking === 0 && nonTicking === 0) return undefined;

  const top: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (top.length >= limit) break;
    const m = /^\s*(\d+)\s*\((\d+)\)\s*:\s*([a-z0-9_:-]+)\s*$/i.exec(line);
    if (m?.[1] === undefined || m[2] === undefined || m[3] === undefined) continue;
    const count = Number(m[1]) + Number(m[2]);
    const shortType = m[3].replace(/^minecraft:/, "");
    top.push(`${shortType} (${count})`);
  }
  return { world: world.replace(/^minecraft:/, ""), ticking, nonTicking, top };
}

export function parseSparkUrls(rawJson: string): { time: number; type: string; url: string }[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const results: { time: number; type: string; url: string }[] = [];
  for (const item of parsed as SparkActivityEntry[]) {
    if (
      typeof item.time === "number" &&
      typeof item.type === "string" &&
      typeof item.data?.value === "string" &&
      item.data.type === "url"
    ) {
      results.push({ time: item.time, type: item.type, url: item.data.value });
    }
  }
  return results;
}

export function findNewSparkUrl(
  rawJson: string,
  expectedType: "Health report" | "Profiler",
  sinceMs: number,
  seenUrls: ReadonlySet<string>,
): string | undefined {
  let best: { time: number; url: string } | undefined;
  for (const entry of parseSparkUrls(rawJson)) {
    if (entry.type !== expectedType) continue;
    if (entry.time < sinceMs || seenUrls.has(entry.url)) continue;
    if (best === undefined || entry.time > best.time) {
      best = { time: entry.time, url: entry.url };
    }
  }
  return best?.url;
}

export function formatLagAlert(report: LagReport, threshold?: number): string {
  const { tps, players, healthUrl, profilerUrl, worlds } = report;
  const header =
    threshold === undefined
      ? `**Server health report** | TPS: \`${tps.tps1m.toFixed(1)}\` / \`${tps.tps5m.toFixed(1)}\` / \`${tps.tps15m.toFixed(1)}\` (1m / 5m / 15m)`
      : `**Low TPS alert** (< ${threshold}) | TPS: \`${tps.tps1m.toFixed(1)}\` / \`${tps.tps5m.toFixed(1)}\` / \`${tps.tps15m.toFixed(1)}\` (1m / 5m / 15m)`;
  const lines = [header];

  const names = players.map((p) => escapeMarkdown(p.name));
  lines.push(`**Online (${names.length}):** ${names.length === 0 ? "none" : names.join(", ")}`);

  if (healthUrl !== undefined) {
    lines.push(`**Spark health report** (chunks & entities): ${healthUrl}`);
  }
  if (profilerUrl !== undefined) {
    lines.push(`**Spark profiler** (CPU call tree + world): ${profilerUrl}`);
  }
  if (healthUrl === undefined && profilerUrl === undefined) {
    lines.push("_Spark reports triggered; check server logs if URLs did not appear._");
  }

  for (const w of worlds) {
    const topStr = w.top.length > 0 ? `: ${w.top.join(", ")}` : "";
    lines.push(`**${w.world}:** ${w.ticking} ticking / ${w.nonTicking} non-ticking${topStr}`);
  }

  return lines.join("\n");
}

export interface LagMonitorDeps {
  execRcon: (command: string) => Promise<string>;
  getPlayers: () => readonly Player[];
  isOnline: () => boolean;
  adminLog: (text: string) => void;
  log: Logger;
  threshold: number;
  pollIntervalMs: number;
  cooldownMs: number;
  consecutiveRequired?: number;
  sparkActivityPath?: string | undefined;
  readActivity?: () => Promise<string | undefined>;
  waitMs?: (ms: number) => Promise<void>;
  now?: () => number;
  sparkWaitTimeoutMs?: number;
  worlds?: readonly string[];
}

export class LagMonitor {
  readonly #deps: LagMonitorDeps;
  readonly #consecutiveRequired: number;
  readonly #now: () => number;
  readonly #waitMs: (ms: number) => Promise<void>;
  readonly #sparkWaitTimeoutMs: number;
  readonly #worlds: readonly string[];
  #timer: NodeJS.Timeout | undefined;
  #checking = false;
  #stopped = false;
  #lowStreak = 0;
  #lastAlertAt = -Infinity;

  constructor(deps: LagMonitorDeps) {
    this.#deps = deps;
    this.#consecutiveRequired = deps.consecutiveRequired ?? 2;
    this.#now = deps.now ?? (() => Date.now());
    this.#waitMs = deps.waitMs ?? ((ms) => delay(ms));
    this.#sparkWaitTimeoutMs = deps.sparkWaitTimeoutMs ?? SPARK_WAIT_TIMEOUT_MS;
    this.#worlds = deps.worlds ?? DEFAULT_WORLDS;
  }

  start(): void {
    if (this.#timer !== undefined || this.#stopped) return;
    this.#timer = setInterval(() => {
      void this.checkOnce();
    }, this.#deps.pollIntervalMs);
  }

  stop(): void {
    this.#stopped = true;
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  async checkOnce(): Promise<boolean> {
    if (this.#stopped || this.#checking || !this.#deps.isOnline()) return false;
    this.#checking = true;
    try {
      const output = await this.#deps.execRcon("tps");
      const tps = parseTps(output);
      if (tps === undefined) {
        this.#deps.log.warn(`could not parse TPS output: ${output.trim()}`);
        return false;
      }
      if (tps.tps1m >= this.#deps.threshold) {
        this.#lowStreak = 0;
        return false;
      }

      this.#lowStreak += 1;
      if (this.#lowStreak < this.#consecutiveRequired) {
        this.#deps.log.info(
          `TPS ${tps.tps1m.toFixed(1)} below ${this.#deps.threshold} (${this.#lowStreak}/${this.#consecutiveRequired})`,
        );
        return false;
      }

      const now = this.#now();
      if (now - this.#lastAlertAt < this.#deps.cooldownMs) {
        return false;
      }

      this.#lastAlertAt = now;
      this.#lowStreak = 0;
      const report = await this.#collectReport(tps);
      this.#deps.adminLog(formatLagAlert(report, this.#deps.threshold));
      return true;
    } catch (error) {
      this.#deps.log.error("TPS check failed", error);
      return false;
    } finally {
      this.#checking = false;
    }
  }

  async captureHealthReport(): Promise<LagReport> {
    const output = await this.#deps.execRcon("tps");
    const tps = parseTps(output) ?? { tps1m: 0, tps5m: 0, tps15m: 0 };
    return this.#collectReport(tps);
  }

  async #readActivityFile(): Promise<string | undefined> {
    if (this.#deps.readActivity !== undefined) return this.#deps.readActivity();
    const path = this.#deps.sparkActivityPath;
    if (path === undefined) return undefined;
    try {
      return await readFile(path, "utf8");
    } catch {
      return undefined;
    }
  }

  async #collectReport(tps: TpsSample): Promise<LagReport> {
    const players = [...this.#deps.getPlayers()];
    const beforeMs = this.#now() - CLOCK_SKEW_MS;
    const beforeRaw = await this.#readActivityFile();
    const seenUrls = new Set(
      beforeRaw === undefined ? [] : parseSparkUrls(beforeRaw).map((entry) => entry.url),
    );

    const safeRcon = async (cmd: string): Promise<string> => {
      try {
        return await this.#deps.execRcon(cmd);
      } catch (error) {
        this.#deps.log.error(`RCON command "${cmd}" failed`, error);
        return "";
      }
    };

    await safeRcon("spark health");
    await safeRcon("spark profiler stop");

    const worlds: WorldEntitySummary[] = [];
    for (const world of this.#worlds) {
      const out = await safeRcon(`paper entity list * ${world}`);
      const summary = parseWorldEntities(world, out);
      if (summary !== undefined) worlds.push(summary);
    }

    let healthUrl: string | undefined;
    let profilerUrl: string | undefined;
    if (this.#deps.readActivity !== undefined || this.#deps.sparkActivityPath !== undefined) {
      const deadline = this.#now() + this.#sparkWaitTimeoutMs;
      while (!this.#stopped) {
        const raw = await this.#readActivityFile();
        if (raw !== undefined) {
          healthUrl ??= findNewSparkUrl(raw, "Health report", beforeMs, seenUrls);
          profilerUrl ??= findNewSparkUrl(raw, "Profiler", beforeMs, seenUrls);
        }
        if (healthUrl !== undefined && profilerUrl !== undefined) break;
        if (this.#now() >= deadline) break;
        await this.#waitMs(SPARK_POLL_INTERVAL_MS);
      }
    }

    return { tps, players, healthUrl, profilerUrl, worlds };
  }
}
