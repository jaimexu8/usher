import {
  VoiceConnectionStatus,
  entersState,
  joinVoiceChannel,
  type VoiceConnection,
} from "@discordjs/voice";
import { Events, type Client, type Guild } from "discord.js";
import type { Logger } from "../log.ts";

export interface VoiceAnchorDeps {
  readonly client: Client<true>;
  readonly guild: Guild;
  readonly channelId: string;
  readonly log: Logger;
}

export class VoiceAnchor {
  readonly #client: Client<true>;
  readonly #guild: Guild;
  readonly #channelId: string;
  readonly #log: Logger;
  #connection: VoiceConnection | undefined;
  #stopped = false;

  constructor(deps: VoiceAnchorDeps) {
    this.#client = deps.client;
    this.#guild = deps.guild;
    this.#channelId = deps.channelId;
    this.#log = deps.log;
  }

  start(): void {
    this.#connect();
    this.#client.on(Events.VoiceStateUpdate, (_oldState, newState) => {
      if (this.#stopped) return;
      if (newState.guild.id !== this.#guild.id) return;
      if (newState.id !== this.#client.user.id) return;
      if (newState.channelId === this.#channelId) return;
      this.#log.info(
        `voice state changed to ${newState.channelId ?? "disconnected"}; rejoining ${this.#channelId}`,
      );
      this.#connect();
    });
  }

  stop(): void {
    this.#stopped = true;
    this.#destroyConnection();
  }

  #destroyConnection(): void {
    const existing = this.#connection;
    this.#connection = undefined;
    if (existing !== undefined && existing.state.status !== VoiceConnectionStatus.Destroyed) {
      existing.destroy();
    }
  }

  #connect(): void {
    if (this.#stopped) return;
    this.#destroyConnection();
    const connection = joinVoiceChannel({
      channelId: this.#channelId,
      guildId: this.#guild.id,
      adapterCreator: this.#guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false,
    });
    this.#connection = connection;

    connection.on("error", (error) => {
      this.#log.error("voice anchor connection error", error);
    });

    connection.on(VoiceConnectionStatus.Disconnected, () => {
      if (this.#stopped || this.#connection !== connection) return;
      void this.#recoverDisconnect(connection);
    });
  }

  async #recoverDisconnect(connection: VoiceConnection): Promise<void> {
    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 3_000),
        entersState(connection, VoiceConnectionStatus.Connecting, 3_000),
      ]);
    } catch {
      if (this.#stopped || this.#connection !== connection) return;
      this.#log.info(`disconnected from voice channel ${this.#channelId}; rejoining`);
      this.#connect();
    }
  }
}
