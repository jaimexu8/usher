import { EventEmitter } from "node:events";
import WebSocket from "ws";
import type { Logger } from "../log.ts";

export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data: unknown) {
    super(`${message} (${code})${data === undefined ? "" : `: ${JSON.stringify(data)}`}`);
    this.code = code;
    this.data = data;
  }
}

export class NotConnectedError extends Error {
  constructor() {
    super("Not connected to the Minecraft server");
  }
}

interface PendingCall {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface RpcEvents {
  connected: [];
  disconnected: [reason: string];
  unavailable: [reason: string];
  notification: [method: string, params: unknown[]];
}

export interface RpcClientOptions {
  url: string;
  secret: string;
  log: Logger;
  callTimeoutMs?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
}

function rawToString(data: WebSocket.RawData): string {
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class RpcClient extends EventEmitter<RpcEvents> {
  readonly #url: string;
  readonly #secret: string;
  readonly #log: Logger;
  readonly #callTimeoutMs: number;
  readonly #minBackoffMs: number;
  readonly #maxBackoffMs: number;
  readonly #pending = new Map<number, PendingCall>();
  #socket: WebSocket | undefined;
  #open = false;
  #nextId = 1;
  #backoffMs: number;
  #reconnectTimer: NodeJS.Timeout | undefined;
  #stopped = true;
  #failing = false;
  #lastError: string | undefined;

  constructor(options: RpcClientOptions) {
    super();
    this.#url = options.url;
    this.#secret = options.secret;
    this.#log = options.log;
    this.#callTimeoutMs = options.callTimeoutMs ?? 10_000;
    this.#minBackoffMs = options.minBackoffMs ?? 1_000;
    this.#maxBackoffMs = options.maxBackoffMs ?? 30_000;
    this.#backoffMs = this.#minBackoffMs;
  }

  get connected(): boolean {
    return this.#open;
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#connect();
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#reconnectTimer);
    this.#socket?.close(1000, "shutting down");
  }

  async call(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const socket = this.#socket;
    if (!this.#open || socket === undefined) throw new NotConnectedError();
    const id = this.#nextId++;
    const message = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params === undefined ? {} : { params }),
    });
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`${method} timed out after ${this.#callTimeoutMs} ms`));
      }, this.#callTimeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      socket.send(message, (error) => {
        if (!(error instanceof Error)) return;
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error);
      });
    });
  }

  #connect(): void {
    const socket = new WebSocket(this.#url, {
      headers: { Authorization: `Bearer ${this.#secret}` },
      handshakeTimeout: 10_000,
    });
    this.#socket = socket;
    this.#lastError = undefined;

    socket.on("open", () => {
      this.#open = true;
      this.#failing = false;
      this.#backoffMs = this.#minBackoffMs;
      this.#log.info(`connected to ${this.#url}`);
      this.emit("connected");
    });
    socket.on("message", (data) => {
      this.#handleMessage(rawToString(data));
    });
    socket.on("unexpected-response", (_request, response) => {
      this.#lastError = `refused with HTTP ${response.statusCode}`;
      socket.terminate();
    });
    socket.on("error", (error) => {
      this.#lastError ??= error.message;
    });
    socket.on("close", (code, reason) => {
      this.#handleClose(
        socket,
        this.#lastError ?? `closed (${code}${reason.length > 0 ? ` ${reason.toString()}` : ""})`,
      );
    });
  }

  #handleClose(socket: WebSocket, reason: string): void {
    if (this.#socket !== socket) return;
    this.#socket = undefined;
    const wasOpen = this.#open;
    this.#open = false;
    for (const [id, call] of this.#pending) {
      clearTimeout(call.timer);
      call.reject(new NotConnectedError());
      this.#pending.delete(id);
    }
    if (wasOpen) {
      this.#log.warn(`management connection lost: ${reason}`);
      this.emit("disconnected", reason);
    } else if (!this.#stopped) {
      if (!this.#failing) this.#log.warn(`cannot reach the management server: ${reason}; retrying`);
      this.#failing = true;
      this.emit("unavailable", reason);
    }
    if (this.#stopped) return;
    const delay = this.#backoffMs;
    this.#backoffMs = Math.min(this.#backoffMs * 2, this.#maxBackoffMs);
    this.#reconnectTimer = setTimeout(() => {
      this.#connect();
    }, delay);
  }

  #handleMessage(raw: string): void {
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      this.#log.warn(`ignoring non-JSON message from management server`);
      return;
    }
    if (!isRecord(message)) return;

    if (typeof message.id === "number") {
      const call = this.#pending.get(message.id);
      if (call === undefined) return;
      this.#pending.delete(message.id);
      clearTimeout(call.timer);
      const error = message.error;
      if (isRecord(error)) {
        const code = typeof error.code === "number" ? error.code : 0;
        const text = typeof error.message === "string" ? error.message : "unknown error";
        call.reject(new RpcError(code, text, error.data));
      } else {
        call.resolve(message.result);
      }
      return;
    }

    if (typeof message.method === "string") {
      const params = Array.isArray(message.params) ? (message.params as unknown[]) : [];
      this.emit("notification", message.method, params);
    }
  }
}
