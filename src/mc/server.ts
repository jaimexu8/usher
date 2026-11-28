import { EventEmitter } from "node:events";
import type { Logger } from "../log.ts";
import type { RpcClient } from "./rpc.ts";

export interface Player {
  id: string;
  name: string;
}

export interface ServerSnapshot {
  online: boolean;
  version: string | undefined;
  maxPlayers: number | undefined;
  players: Player[];
}

interface ServerEvents {
  sync: [snapshot: ServerSnapshot];
  joined: [player: Player];
  left: [player: Player];
  started: [];
  stopping: [];
  offline: [reason: string];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parsePlayer(value: unknown): Player | undefined {
  if (!isRecord(value)) return undefined;
  const { id, name } = value;
  if (typeof id !== "string" || typeof name !== "string") return undefined;
  return { id, name };
}

function parsePlayers(value: unknown): Player[] {
  if (!Array.isArray(value)) return [];
  return value.map(parsePlayer).filter((player) => player !== undefined);
}

type Notification = readonly [method: string, params: unknown[]];

const NOTIFY = "minecraft:notification/";
export const STOPPING = "server stopping";

export class MinecraftServer extends EventEmitter<ServerEvents> {
  readonly #rpc: RpcClient;
  readonly #log: Logger;
  readonly #players = new Map<string, Player>();
  #started = false;
  #version: string | undefined;
  #maxPlayers: number | undefined;
  #syncing: Notification[] | undefined;
  #generation = 0;
  #offlineReported = false;

  constructor(rpc: RpcClient, log: Logger) {
    super();
    this.#rpc = rpc;
    this.#log = log;
    rpc.on("connected", () => {
      void this.#sync();
    });
    rpc.on("disconnected", (reason) => {
      this.#generation++;
      this.#syncing = undefined;
      this.#markOffline(reason);
    });
    rpc.on("unavailable", (reason) => {
      this.#markOffline(reason);
    });
    rpc.on("notification", (method, params) => {
      if (this.#syncing !== undefined) {
        this.#syncing.push([method, params]);
      } else {
        this.#handleNotification(method, params);
      }
    });
  }

  get snapshot(): ServerSnapshot {
    return {
      online: this.#rpc.connected && this.#started,
      version: this.#version,
      maxPlayers: this.#maxPlayers,
      players: [...this.#players.values()].sort((a, b) =>
        a.name.localeCompare(b.name, "en", { sensitivity: "base" }),
      ),
    };
  }

  findOnline(name: string): Player | undefined {
    const wanted = name.toLowerCase();
    return [...this.#players.values()].find((player) => player.name.toLowerCase() === wanted);
  }

  async kick(name: string, reason: string): Promise<string | undefined> {
    const result = await this.#rpc.call("minecraft:players/kick", {
      kick: [{ player: { name }, message: { literal: reason } }],
    });
    const first: unknown = Array.isArray(result) ? result[0] : undefined;
    return isRecord(first) && typeof first.name === "string" ? first.name : undefined;
  }

  async ban(name: string, reason: string, source: string): Promise<Player | undefined> {
    const result = await this.#rpc.call("minecraft:bans/add", {
      add: [{ player: { name }, reason, source }],
    });
    const wanted = name.toLowerCase();
    return parsePlayers(
      Array.isArray(result) ? result.map((ban) => (isRecord(ban) ? ban.player : undefined)) : [],
    ).find((player) => player.name.toLowerCase() === wanted);
  }

  async pardon(name: string): Promise<boolean> {
    const before = await this.#bannedNames();
    if (!before.has(name.toLowerCase())) return false;
    await this.#rpc.call("minecraft:bans/remove", { remove: [{ name }] });
    return true;
  }

  async say(text: string): Promise<void> {
    await this.#rpc.call("minecraft:server/system_message", {
      message: { message: { literal: text }, overlay: false },
    });
  }

  async #bannedNames(): Promise<Set<string>> {
    const result = await this.#rpc.call("minecraft:bans");
    const players = Array.isArray(result)
      ? parsePlayers(result.map((ban) => (isRecord(ban) ? ban.player : undefined)))
      : [];
    return new Set(players.map((player) => player.name.toLowerCase()));
  }

  async #sync(): Promise<void> {
    const generation = ++this.#generation;
    this.#syncing = [];
    try {
      const [status, maxPlayers] = await Promise.all([
        this.#rpc.call("minecraft:server/status"),
        this.#rpc.call("minecraft:serversettings/max_players"),
      ]);
      if (generation !== this.#generation) return;
      const state = isRecord(status) ? status : {};
      this.#started = state.started === true;
      this.#version =
        isRecord(state.version) && typeof state.version.name === "string"
          ? state.version.name
          : undefined;
      this.#maxPlayers = typeof maxPlayers === "number" ? maxPlayers : undefined;
      this.#players.clear();
      for (const player of parsePlayers(state.players)) this.#players.set(player.id, player);
    } catch (error) {
      if (generation !== this.#generation) return;
      this.#log.error("failed to read server status", error);
      this.#syncing = undefined;
      return;
    }

    const buffered = this.#syncing;
    this.#syncing = undefined;
    const recovered = this.#offlineReported && this.#started;
    this.#offlineReported = !this.#started;
    this.emit("sync", this.snapshot);
    if (recovered) this.emit("started");
    for (const [method, params] of buffered) this.#handleNotification(method, params);
  }

  #markOffline(reason: string): void {
    this.#started = false;
    this.#players.clear();
    if (this.#offlineReported) return;
    this.#offlineReported = true;
    this.emit("offline", reason);
  }

  #handleNotification(method: string, params: unknown[]): void {
    switch (method) {
      case `${NOTIFY}players/joined`: {
        const player = parsePlayer(params[0]);
        if (player === undefined || this.#players.has(player.id)) return;
        this.#players.set(player.id, player);
        this.emit("joined", player);
        return;
      }
      case `${NOTIFY}players/left`: {
        const player = parsePlayer(params[0]);
        if (player === undefined || !this.#players.delete(player.id)) return;
        this.emit("left", player);
        return;
      }
      case `${NOTIFY}server/started`:
        if (this.#started) return;
        this.#started = true;
        this.#offlineReported = false;
        this.emit("started");
        this.emit("sync", this.snapshot);
        return;
      case `${NOTIFY}server/stopping`:
        this.emit("stopping");
        this.#markOffline(STOPPING);
        return;
      default:
        return;
    }
  }
}
