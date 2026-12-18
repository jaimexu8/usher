import { createHmac, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "usher_session";
export const STATE_COOKIE = "usher_oauth_state";
export const SESSION_TTL_MS = 7 * 24 * 60 * 60_000;
const STATE_TTL_S = 10 * 60;
const LOGIN_WINDOW_MS = 15 * 60_000;
const LOGIN_MAX_FAILURES = 10;

export interface SessionUser {
  readonly id: string;
  readonly username: string;
  readonly avatarUrl: string | undefined;
}

function isSessionPayload(
  value: unknown,
): value is { id: string; username: string; avatarUrl: string | null; expires: number } {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    /^\d{1,20}$/.test(record.id) &&
    typeof record.username === "string" &&
    (typeof record.avatarUrl === "string" || record.avatarUrl === null) &&
    typeof record.expires === "number"
  );
}

export class Sessions {
  readonly #key: Buffer;

  constructor(secret: string) {
    this.#key = createHmac("sha256", "usher-web-session").update(secret).digest();
  }

  issue(user: SessionUser, now: number): string {
    const payload = Buffer.from(
      JSON.stringify({
        id: user.id,
        username: user.username,
        avatarUrl: user.avatarUrl ?? null,
        expires: now + SESSION_TTL_MS,
      }),
    ).toString("base64url");
    return `${payload}.${this.#sign(payload)}`;
  }

  verify(token: string | undefined, now: number): SessionUser | undefined {
    if (token === undefined) return undefined;
    const [payload, signature, extra] = token.split(".");
    if (payload === undefined || signature === undefined || extra !== undefined) return undefined;
    const expected = Buffer.from(this.#sign(payload));
    const provided = Buffer.from(signature);
    if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
      return undefined;
    }
    if (!isSessionPayload(parsed) || parsed.expires <= now) return undefined;
    return { id: parsed.id, username: parsed.username, avatarUrl: parsed.avatarUrl ?? undefined };
  }

  #sign(value: string): string {
    return createHmac("sha256", this.#key).update(value).digest("base64url");
  }
}

export function sessionCookie(token: string): string {
  const maxAge = Math.floor(SESSION_TTL_MS / 1_000);
  return `${SESSION_COOKIE}=${token}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

export function clearedSessionCookie(): string {
  return `${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

export function stateCookie(state: string): string {
  return `${STATE_COOKIE}=${state}; Max-Age=${STATE_TTL_S}; Path=/auth; HttpOnly; Secure; SameSite=Lax`;
}

export function clearedStateCookie(): string {
  return `${STATE_COOKIE}=; Max-Age=0; Path=/auth; HttpOnly; Secure; SameSite=Lax`;
}

export function stateMatches(provided: string | null, expected: string | undefined): boolean {
  if (provided === null || expected === undefined || provided === "") return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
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
