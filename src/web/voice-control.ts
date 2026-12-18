export class VoiceControlError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface VoiceControl {
  play(path: string, interrupt: boolean): Promise<void>;
  stop(): Promise<void>;
  reschedule(): Promise<void>;
}

export class VoiceControlClient implements VoiceControl {
  readonly #url: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;

  constructor(url: string, token: string, fetchImpl: typeof fetch = fetch) {
    this.#url = url;
    this.#token = token;
    this.#fetch = fetchImpl;
  }

  play(path: string, interrupt: boolean): Promise<void> {
    return this.#post("/play", { path, interrupt });
  }

  stop(): Promise<void> {
    return this.#post("/stop", {});
  }

  reschedule(): Promise<void> {
    return this.#post("/reschedule", {});
  }

  async #post(route: string, body: Record<string, string | boolean>): Promise<void> {
    let response: Response;
    try {
      response = await this.#fetch(new URL(route, this.#url), {
        method: "POST",
        headers: { authorization: `Bearer ${this.#token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      throw new VoiceControlError(503, "the bot is not reachable");
    }
    if (response.ok) return;
    const reply = (await response.json().catch(() => ({}))) as { error?: unknown };
    const message = typeof reply.error === "string" ? reply.error : "the bot refused the request";
    throw new VoiceControlError(response.status === 401 ? 502 : response.status, message);
  }
}
