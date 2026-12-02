import { open, stat } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import type { Logger } from "../log.ts";

export interface DeathLine {
  name: string;
  cause: string;
}

const LINE = /^\[[^\]]*\] \[Server thread\/INFO\]: (?:System chat: )?(\S+) (.+)$/;
const DEATH =
  /^(?:was (?!kicked\b)|died\b|drowned\b|blew up\b|hit the ground too hard|fell |went up in flames|went off with a bang|walked into |burned to death|tried to swim in lava|suffocated |starved to death|froze to death|withered away|experienced kinetic energy|discovered the floor was lava|didn't want to live|left the confines of this world|dried out)/;

export function parseDeathLine(line: string): DeathLine | undefined {
  const match = LINE.exec(line.trimEnd());
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  if (!DEATH.test(match[2])) return undefined;
  return { name: match[1], cause: match[2] };
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export interface LogTailerOptions {
  path: string;
  onLine: (line: string) => void;
  log: Logger;
  intervalMs?: number;
}

export class LogTailer {
  readonly #path: string;
  readonly #onLine: (line: string) => void;
  readonly #log: Logger;
  readonly #intervalMs: number;
  #timer: NodeJS.Timeout | undefined;
  #stopped = false;
  #inode: number | undefined;
  #offset = 0;
  #decoder = new StringDecoder("utf8");
  #partial = "";

  constructor(options: LogTailerOptions) {
    this.#path = options.path;
    this.#onLine = options.onLine;
    this.#log = options.log;
    this.#intervalMs = options.intervalMs ?? 1_000;
  }

  async start(): Promise<void> {
    try {
      const info = await stat(this.#path);
      this.#inode = info.ino;
      this.#offset = info.size;
      this.#log.info(`watching ${this.#path} for player deaths`);
    } catch (error: unknown) {
      if (!isMissing(error)) throw error;
      this.#log.warn(`${this.#path} does not exist yet; deaths are logged once it appears`);
    }
    this.#schedule();
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
  }

  async poll(): Promise<void> {
    let info;
    try {
      info = await stat(this.#path);
    } catch (error: unknown) {
      if (isMissing(error)) return;
      throw error;
    }
    if (info.ino !== this.#inode || info.size < this.#offset) {
      this.#inode = info.ino;
      this.#offset = 0;
      this.#decoder = new StringDecoder("utf8");
      this.#partial = "";
    }
    if (info.size <= this.#offset) return;

    const length = info.size - this.#offset;
    const buffer = Buffer.alloc(length);
    const file = await open(this.#path, "r");
    let bytesRead;
    try {
      ({ bytesRead } = await file.read(buffer, 0, length, this.#offset));
    } finally {
      await file.close();
    }
    this.#offset += bytesRead;

    const lines = (this.#partial + this.#decoder.write(buffer.subarray(0, bytesRead))).split("\n");
    this.#partial = lines.pop() ?? "";
    for (const line of lines) this.#onLine(line);
  }

  #schedule(): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => {
      this.poll()
        .catch((error: unknown) => {
          this.#log.error(`failed to read ${this.#path}`, error);
        })
        .finally(() => {
          this.#schedule();
        });
    }, this.#intervalMs);
  }
}
