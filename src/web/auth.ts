import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "usher_session";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;
const LOGIN_WINDOW_MS = 15 * 60_000;
const LOGIN_MAX_FAILURES = 10;

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export function passwordMatches(input: string, password: string): boolean {
  return timingSafeEqual(digest(input), digest(password));
}

export class Sessions {
  readonly #key: Buffer;

  constructor(password: string) {
    this.#key = createHmac("sha256", "usher-web-session").update(password).digest();
  }

  issue(now: number): string {
    const expires = String(now + SESSION_TTL_MS);
    return `${expires}.${this.#sign(expires)}`;
  }

  verify(token: string | undefined, now: number): boolean {
    if (token === undefined) return false;
    const [expires, signature, extra] = token.split(".");
    if (expires === undefined || signature === undefined || extra !== undefined) return false;
    const expected = Buffer.from(this.#sign(expires));
    const provided = Buffer.from(signature);
    if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) return false;
    return Number(expires) > now;
  }

  #sign(value: string): string {
    return createHmac("sha256", this.#key).update(value).digest("base64url");
  }
}

export function sessionCookie(token: string): string {
  const maxAge = Math.floor(SESSION_TTL_MS / 1_000);
  return `${SESSION_COOKIE}=${token}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Strict`;
}

export function clearedSessionCookie(): string {
  return `${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`;
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return undefined;
}

export class LoginLimiter {
  readonly #failures = new Map<string, number[]>();

  blocked(key: string, now: number): boolean {
    return this.#recent(key, now).length >= LOGIN_MAX_FAILURES;
  }

  fail(key: string, now: number): void {
    this.#failures.set(key, [...this.#recent(key, now), now]);
  }

  succeed(key: string): void {
    this.#failures.delete(key);
  }

  #recent(key: string, now: number): number[] {
    const recent = (this.#failures.get(key) ?? []).filter((at) => now - at < LOGIN_WINDOW_MS);
    if (recent.length === 0) this.#failures.delete(key);
    return recent;
  }
}
