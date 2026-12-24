export type PowerAction = "start" | "stop" | "restart";
export type PowerResult = "done" | "unchanged";

// Must exceed the 60s the image gives Paper to save (mc-server-runner --stop-duration),
// or Docker kills it mid-save.
const STOP_TIMEOUT_SECONDS = 90;
const REQUEST_TIMEOUT_MS = (STOP_TIMEOUT_SECONDS + 30) * 1_000;

export class PowerBusyError extends Error {
  readonly action: PowerAction;

  constructor(action: PowerAction) {
    super(`a ${action} is already in progress`);
    this.action = action;
  }
}

export class ServerPower {
  readonly #containerUrl: string;
  #running: PowerAction | undefined;

  constructor(containerUrl: string) {
    this.#containerUrl = containerUrl.replace(/\/+$/, "");
  }

  async run(action: PowerAction): Promise<PowerResult> {
    if (this.#running !== undefined) throw new PowerBusyError(this.#running);
    this.#running = action;
    try {
      return await this.#request(action);
    } finally {
      this.#running = undefined;
    }
  }

  async #request(action: PowerAction): Promise<PowerResult> {
    const query = action === "start" ? "" : `?t=${String(STOP_TIMEOUT_SECONDS)}`;
    const response = await fetch(`${this.#containerUrl}/${action}${query}`, {
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = await response.text();
    if (response.status === 204) return "done";
    if (response.status === 304) return "unchanged";
    throw new Error(`Docker ${action} failed with ${String(response.status)}: ${body.trim()}`);
  }
}
