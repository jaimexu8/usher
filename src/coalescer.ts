export interface CoalescerOptions<T> {
  apply: (value: T) => Promise<void>;
  equals?: (a: T, b: T) => boolean;
  limit?: { count: number; windowMs: number };
  now?: () => number;
  onError: (error: unknown) => void;
}

export class RetryAfter extends Error {
  readonly delayMs: number;

  constructor(delayMs: number, options?: ErrorOptions) {
    super(`retry after ${delayMs} ms`, options);
    this.delayMs = delayMs;
  }
}

const NOTHING = Symbol("nothing");
const MIN_ERROR_DELAY_MS = 30_000;
const MAX_ERROR_DELAY_MS = 10 * 60_000;

export class Coalescer<T> {
  readonly #apply: (value: T) => Promise<void>;
  readonly #equals: (a: T, b: T) => boolean;
  readonly #limit: { count: number; windowMs: number } | undefined;
  readonly #now: () => number;
  readonly #onError: (error: unknown) => void;
  readonly #history: number[] = [];
  #wanted: T | typeof NOTHING = NOTHING;
  #applied: T | typeof NOTHING = NOTHING;
  #running = false;
  #timer: NodeJS.Timeout | undefined;
  #blockedUntil = 0;
  #errorDelayMs = MIN_ERROR_DELAY_MS;
  #idle: (() => void)[] = [];

  constructor(options: CoalescerOptions<T>) {
    this.#apply = options.apply;
    this.#equals = options.equals ?? Object.is;
    this.#limit = options.limit;
    this.#now = options.now ?? Date.now;
    this.#onError = options.onError;
  }

  set(value: T): void {
    this.#wanted = value;
    this.#pump();
  }

  forget(): void {
    this.#applied = NOTHING;
  }

  idle(): Promise<void> {
    if (!this.#busy()) return Promise.resolve();
    return new Promise((resolve) => this.#idle.push(resolve));
  }

  dispose(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#wanted = NOTHING;
    this.#settle();
  }

  #busy(): boolean {
    return this.#running || this.#timer !== undefined;
  }

  #settle(): void {
    if (this.#busy()) return;
    for (const resolve of this.#idle.splice(0)) resolve();
  }

  #waitMs(): number {
    const now = this.#now();
    let wait = Math.max(0, this.#blockedUntil - now);
    const limit = this.#limit;
    if (limit !== undefined) {
      while (this.#history.length > 0 && (this.#history[0] ?? 0) <= now - limit.windowMs) {
        this.#history.shift();
      }
      if (this.#history.length >= limit.count) {
        const oldest = this.#history[this.#history.length - limit.count] ?? now;
        wait = Math.max(wait, oldest + limit.windowMs - now);
      }
    }
    return wait;
  }

  #pump(): void {
    if (this.#busy()) return;
    const wanted = this.#wanted;
    if (wanted === NOTHING) {
      this.#settle();
      return;
    }
    if (this.#applied !== NOTHING && this.#equals(this.#applied, wanted)) {
      this.#wanted = NOTHING;
      this.#settle();
      return;
    }
    const wait = this.#waitMs();
    if (wait > 0) {
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        this.#pump();
      }, wait);
      return;
    }
    this.#wanted = NOTHING;
    this.#running = true;
    this.#history.push(this.#now());
    this.#apply(wanted)
      .then(
        () => {
          this.#applied = wanted;
          this.#errorDelayMs = MIN_ERROR_DELAY_MS;
        },
        (error: unknown) => {
          if (this.#wanted === NOTHING) this.#wanted = wanted;
          if (error instanceof RetryAfter) {
            this.#blockedUntil = this.#now() + error.delayMs;
          } else {
            this.#blockedUntil = this.#now() + this.#errorDelayMs;
            this.#errorDelayMs = Math.min(this.#errorDelayMs * 2, MAX_ERROR_DELAY_MS);
            this.#onError(error);
          }
        },
      )
      .finally(() => {
        this.#running = false;
        this.#pump();
      });
  }
}
