import {
  VoiceConnectionStatus,
  entersState,
  joinVoiceChannel,
  type VoiceConnection,
} from "@discordjs/voice";
import {
  ChannelType,
  Events,
  GatewayOpcodes,
  type Client,
  type DMChannel,
  type Guild,
  type GuildMember,
  type NonThreadGuildBasedChannel,
  type PartialGuildMember,
  type VoiceState,
} from "discord.js";
import type { Logger } from "../log.ts";

const DEFAULT_TIMEOUT_GRACE_MS = 250;
const DEFAULT_RETRY_BASE_MS = 2_000;
const DEFAULT_RETRY_MAX_MS = 30_000;
const DEFAULT_CONNECTING_TIMEOUT_MS = 10_000;
const DEFAULT_RECONCILE_INTERVAL_MS = 30_000;
const DISCONNECT_RECOVERY_WAIT_MS = 3_000;

type ServerVoiceState = Pick<VoiceState, "channelId" | "serverMute" | "serverDeaf">;

export interface ServerVoiceReset {
  readonly mute?: false;
  readonly deaf?: false;
}

export interface VoiceChannelOption {
  readonly id: string;
  readonly humans: number;
  readonly position: number;
}

export function pickVoiceChannel(
  options: readonly VoiceChannelOption[],
  currentId: string | null,
): string | null {
  const most = Math.max(0, ...options.map((option) => option.humans));
  if (most === 0) return null;
  const busiest = options
    .filter((option) => option.humans === most)
    .toSorted((a, b) => a.position - b.position);
  if (busiest.some((option) => option.id === currentId)) return currentId;
  return busiest[0]?.id ?? null;
}

export interface VoiceAnchorDeps {
  readonly client: Client<true>;
  readonly guild: Guild;
  readonly log: Logger;
  readonly join?: (channelId: string) => VoiceConnection;
  readonly leave?: () => void;
  readonly onConnection?: ((connection: VoiceConnection) => void) | undefined;
  readonly resetServerVoice?: (reset: ServerVoiceReset) => Promise<void>;
  readonly fetchTimeoutUntilMs?: () => Promise<number | null>;
  readonly now?: () => number;
  readonly timeoutGraceMs?: number;
  readonly retryBaseMs?: number;
  readonly retryMaxMs?: number;
  readonly connectingTimeoutMs?: number;
  readonly reconcileIntervalMs?: number;
}

export class VoiceAnchor {
  readonly #client: Client<true>;
  readonly #guild: Guild;
  readonly #log: Logger;
  readonly #joinFn: (channelId: string) => VoiceConnection;
  readonly #leaveFn: () => void;
  readonly #onConnection: ((connection: VoiceConnection) => void) | undefined;
  readonly #resetServerVoice: (reset: ServerVoiceReset) => Promise<void>;
  readonly #fetchTimeoutUntilMs: (() => Promise<number | null>) | undefined;
  readonly #now: () => number;
  readonly #timeoutGraceMs: number;
  readonly #retryBaseMs: number;
  readonly #retryMaxMs: number;
  readonly #connectingTimeoutMs: number;
  readonly #reconcileIntervalMs: number;

  readonly #onVoiceStateUpdate = (oldState: VoiceState, newState: VoiceState): void => {
    this.#handleVoiceStateUpdate(oldState, newState);
  };
  readonly #onGuildMemberUpdate = (
    _oldMember: GuildMember | PartialGuildMember,
    newMember: GuildMember,
  ): void => {
    this.#handleGuildMemberUpdate(newMember);
  };
  readonly #onChannelUpdate = (
    _oldChannel: DMChannel | NonThreadGuildBasedChannel,
    newChannel: DMChannel | NonThreadGuildBasedChannel,
  ): void => {
    this.#handleChannelUpdate(newChannel);
  };
  readonly #onShardReady = (shardId: number): void => {
    this.#handleShardReconnect(shardId, "shard ready");
  };
  readonly #onShardResume = (shardId: number): void => {
    this.#handleShardReconnect(shardId, "shard resumed");
  };

  #connection: VoiceConnection | undefined;
  #channelId: string | null = null;
  #voiceChannelId: string | null = null;
  #timedOutUntilMs: number | null | undefined;
  #scheduledTimeoutUntilMs: number | undefined;
  #timeoutTimer: NodeJS.Timeout | undefined;
  #retryTimer: NodeJS.Timeout | undefined;
  #reconcileTimer: NodeJS.Timeout | undefined;
  #retryAttempts = 0;
  #resettingServerVoice = false;
  #pendingServerVoiceState: ServerVoiceState | undefined;
  #stopped = false;

  constructor(deps: VoiceAnchorDeps) {
    this.#client = deps.client;
    this.#guild = deps.guild;
    this.#log = deps.log;
    this.#joinFn =
      deps.join ??
      ((channelId) =>
        joinVoiceChannel({
          channelId,
          guildId: this.#guild.id,
          adapterCreator: this.#guild.voiceAdapterCreator,
          selfDeaf: false,
          selfMute: false,
        }));
    this.#leaveFn =
      deps.leave ??
      (() => {
        this.#guild.shard.send({
          op: GatewayOpcodes.VoiceStateUpdate,
          d: { guild_id: this.#guild.id, channel_id: null, self_mute: false, self_deaf: false },
        });
      });
    this.#onConnection = deps.onConnection;
    this.#resetServerVoice =
      deps.resetServerVoice ??
      (async (reset) => {
        await this.#guild.members.edit(this.#client.user.id, {
          ...reset,
          reason: "Usher stays unmuted and undeafened",
        });
      });
    this.#fetchTimeoutUntilMs =
      deps.fetchTimeoutUntilMs ??
      (deps.join !== undefined
        ? undefined
        : async () => {
            const me = await this.#guild.members.fetchMe({ force: true });
            return me.communicationDisabledUntilTimestamp;
          });
    this.#now = deps.now ?? (() => Date.now());
    this.#timeoutGraceMs = deps.timeoutGraceMs ?? DEFAULT_TIMEOUT_GRACE_MS;
    this.#retryBaseMs = deps.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
    this.#retryMaxMs = deps.retryMaxMs ?? DEFAULT_RETRY_MAX_MS;
    this.#connectingTimeoutMs = deps.connectingTimeoutMs ?? DEFAULT_CONNECTING_TIMEOUT_MS;
    this.#reconcileIntervalMs = deps.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS;
  }

  start(): void {
    this.#voiceChannelId = this.#guild.members.me?.voice.channelId ?? null;
    this.#channelId = pickVoiceChannel(this.#voiceChannelOptions(), this.#voiceChannelId);
    this.#timedOutUntilMs = undefined;

    this.#client.on(Events.VoiceStateUpdate, this.#onVoiceStateUpdate);
    this.#client.on(Events.GuildMemberUpdate, this.#onGuildMemberUpdate);
    this.#client.on(Events.ChannelUpdate, this.#onChannelUpdate);
    this.#client.on(Events.ShardReady, this.#onShardReady);
    this.#client.on(Events.ShardResume, this.#onShardResume);

    this.#reconcileTimer = setInterval(() => {
      if (this.#stopped) return;
      this.#periodicReconcile();
    }, this.#reconcileIntervalMs);
    this.#reconcileTimer.unref();

    const now = this.#now();
    const untilMs = this.#activeTimeoutUntilMs(now);
    if (untilMs !== undefined) {
      this.#scheduleTimeoutRejoin(untilMs, now);
      return;
    }
    this.#join();
  }

  stop(): void {
    this.#stopped = true;
    this.#client.off(Events.VoiceStateUpdate, this.#onVoiceStateUpdate);
    this.#client.off(Events.GuildMemberUpdate, this.#onGuildMemberUpdate);
    this.#client.off(Events.ChannelUpdate, this.#onChannelUpdate);
    this.#client.off(Events.ShardReady, this.#onShardReady);
    this.#client.off(Events.ShardResume, this.#onShardResume);
    this.#clearTimeoutTimer();
    this.#clearRetryTimer();
    clearInterval(this.#reconcileTimer);
    this.#reconcileTimer = undefined;
    this.#destroyConnection(true);
  }

  #isAnchored(): boolean {
    if (this.#channelId === null) {
      return this.#voiceChannelId === null && this.#connection === undefined;
    }
    return (
      this.#voiceChannelId === this.#channelId &&
      this.#connection?.state.status === VoiceConnectionStatus.Ready
    );
  }

  #voiceChannelOptions(): VoiceChannelOption[] {
    const afkChannelId = this.#guild.afkChannelId;
    const botId = this.#client.user.id;
    const options: VoiceChannelOption[] = [];
    for (const channel of this.#guild.channels.cache.values()) {
      if (channel.type !== ChannelType.GuildVoice || channel.id === afkChannelId) continue;
      if (!channel.joinable && !channel.members.has(botId)) continue;
      options.push({
        id: channel.id,
        humans: channel.members.filter((member) => !member.user.bot).size,
        position: channel.position,
      });
    }
    return options;
  }

  #pickChannel(): string | null {
    return pickVoiceChannel(this.#voiceChannelOptions(), this.#channelId);
  }

  #followCrowd(): void {
    if (this.#stopped || this.#timeoutTimer !== undefined) return;
    if (this.#pickChannel() === this.#channelId) return;
    this.#retryAttempts = 0;
    this.#join();
  }

  #activeTimeoutUntilMs(now: number): number | undefined {
    const liveUntilMs = this.#guild.members.me?.communicationDisabledUntilTimestamp;
    const untilMs =
      this.#timedOutUntilMs !== undefined ? this.#timedOutUntilMs : (liveUntilMs ?? null);
    if (untilMs !== null && untilMs > now) {
      return untilMs;
    }
    return undefined;
  }

  #handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): void {
    if (this.#stopped) return;
    if (newState.guild.id !== this.#guild.id) return;

    if (newState.id !== this.#client.user.id) {
      if (oldState.channelId === newState.channelId) return;
      if (
        oldState.channelId === this.#channelId &&
        !this.#isAnchored() &&
        this.#timeoutTimer === undefined
      ) {
        this.#retryAttempts = 0;
        this.#join();
        return;
      }
      this.#followCrowd();
      return;
    }

    const memberUntilMs = newState.member?.communicationDisabledUntilTimestamp;
    if (memberUntilMs !== undefined) {
      this.#timedOutUntilMs = memberUntilMs;
    }

    this.#voiceChannelId = newState.channelId;
    this.#undoServerMuteAndDeafen(newState);
    if (newState.channelId === this.#channelId) {
      if (this.#isAnchored()) {
        this.#retryAttempts = 0;
        this.#clearRetryTimer();
      } else {
        this.#scheduleRetry();
      }
      return;
    }

    this.#retryAttempts = 0;
    const now = this.#now();
    const untilMs = this.#activeTimeoutUntilMs(now);
    if (untilMs !== undefined) {
      this.#scheduleTimeoutRejoin(untilMs, now);
      return;
    }

    this.#log.info(`voice state changed to ${newState.channelId ?? "disconnected"}; rejoining`);
    this.#join();
  }

  #undoServerMuteAndDeafen(state: ServerVoiceState): void {
    if (this.#stopped) return;
    if (this.#resettingServerVoice) {
      this.#pendingServerVoiceState = state;
      return;
    }
    if (state.channelId === null) return;
    const reset: ServerVoiceReset = {
      ...(state.serverMute === true && { mute: false }),
      ...(state.serverDeaf === true && { deaf: false }),
    };
    if (reset.mute === undefined && reset.deaf === undefined) return;

    const what = [reset.mute === false && "muted", reset.deaf === false && "deafened"]
      .filter(Boolean)
      .join(" and ");
    this.#log.info(`server ${what}; undoing it`);
    this.#resettingServerVoice = true;
    void this.#resetServerVoice(reset)
      .catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        this.#log.warn(`failed to undo server ${what}: ${detail}`);
      })
      .finally(() => {
        this.#resettingServerVoice = false;
        const pending = this.#pendingServerVoiceState;
        this.#pendingServerVoiceState = undefined;
        if (pending !== undefined) this.#undoServerMuteAndDeafen(pending);
      });
  }

  #handleGuildMemberUpdate(newMember: GuildMember): void {
    if (this.#stopped) return;
    if (newMember.guild.id !== this.#guild.id) return;
    if (newMember.id !== this.#client.user.id) return;

    this.#timedOutUntilMs = newMember.communicationDisabledUntilTimestamp;
    const now = this.#now();
    const untilMs = this.#activeTimeoutUntilMs(now);
    if (untilMs !== undefined) {
      this.#scheduleTimeoutRejoin(untilMs, now);
      return;
    }

    const wasWaitingForTimeout = this.#timeoutTimer !== undefined;
    this.#clearTimeoutTimer();
    if (this.#isAnchored()) return;

    this.#retryAttempts = 0;
    this.#log.info(
      wasWaitingForTimeout
        ? `timeout cleared; rejoining ${this.#channelId}`
        : `bot member updated while unanchored; rejoining ${this.#channelId}`,
    );
    this.#join();
  }

  #handleChannelUpdate(newChannel: DMChannel | NonThreadGuildBasedChannel): void {
    if (this.#stopped) return;
    if (newChannel.id !== this.#channelId || this.#isAnchored()) {
      this.#followCrowd();
      return;
    }

    const now = this.#now();
    const untilMs = this.#activeTimeoutUntilMs(now);
    if (untilMs !== undefined) {
      this.#scheduleTimeoutRejoin(untilMs, now);
      return;
    }

    this.#retryAttempts = 0;
    this.#log.info(`target voice channel ${this.#channelId} updated; rejoining`);
    this.#join();
  }

  #handleShardReconnect(shardId: number, reason: string): void {
    if (this.#stopped) return;
    if (this.#guild.shardId !== shardId) return;

    this.#voiceChannelId = this.#guild.members.me?.voice.channelId ?? null;
    this.#timedOutUntilMs = undefined;
    if (this.#isAnchored()) return;

    const now = this.#now();
    const untilMs = this.#activeTimeoutUntilMs(now);
    if (untilMs !== undefined) {
      this.#scheduleTimeoutRejoin(untilMs, now);
      return;
    }

    this.#retryAttempts = 0;
    this.#log.info(`${reason}; ensuring voice connection to ${this.#channelId}`);
    this.#join();
  }

  #periodicReconcile(): void {
    const liveChannelId = this.#guild.members.me?.voice.channelId;
    if (liveChannelId !== undefined) {
      this.#voiceChannelId = liveChannelId;
    }
    if (this.#isAnchored()) {
      this.#followCrowd();
      return;
    }

    const now = this.#now();
    const untilMs = this.#activeTimeoutUntilMs(now);
    if (untilMs !== undefined) {
      this.#scheduleTimeoutRejoin(untilMs, now);
      return;
    }

    if (this.#retryTimer !== undefined) return;
    this.#log.info(`reconciling unanchored voice state; rejoining ${this.#channelId}`);
    this.#join();
  }

  #scheduleTimeoutRejoin(untilMs: number, now: number): void {
    this.#clearRetryTimer();
    if (this.#scheduledTimeoutUntilMs === untilMs && this.#timeoutTimer !== undefined) {
      return;
    }

    this.#clearTimeoutTimer();
    this.#scheduledTimeoutUntilMs = untilMs;
    const delayMs = Math.max(0, untilMs - now) + this.#timeoutGraceMs;
    this.#log.info(
      `timed out until ${new Date(untilMs).toISOString()}; rejoining ${this.#channelId} in ${delayMs}ms`,
    );
    this.#timeoutTimer = setTimeout(() => {
      this.#timeoutTimer = undefined;
      this.#scheduledTimeoutUntilMs = undefined;
      if (this.#stopped) return;

      const wokeAt = this.#now();
      const remainingUntilMs = this.#activeTimeoutUntilMs(wokeAt);
      if (remainingUntilMs !== undefined) {
        this.#scheduleTimeoutRejoin(remainingUntilMs, wokeAt);
        return;
      }
      if (this.#isAnchored()) return;

      this.#retryAttempts = 0;
      this.#log.info(`timeout expired; rejoining ${this.#channelId}`);
      this.#join();
    }, delayMs);
  }

  #join(): void {
    if (this.#stopped) return;
    const channelId = this.#pickChannel();
    if (channelId === null) {
      this.#channelId = null;
      this.#leave();
      return;
    }

    const now = this.#now();
    const untilMs = this.#activeTimeoutUntilMs(now);
    if (untilMs !== undefined) {
      this.#scheduleTimeoutRejoin(untilMs, now);
      return;
    }

    if (channelId !== this.#channelId) {
      this.#log.info(`joining busiest voice channel ${channelId}`);
      this.#channelId = channelId;
    }
    const connection = this.#joinFn(channelId);
    if (connection !== this.#connection) {
      this.#destroyConnection(false);
      this.#connection = connection;
      this.#attachConnection(connection);
      this.#onConnection?.(connection);
    }

    if (this.#isAnchored()) {
      this.#retryAttempts = 0;
      this.#clearRetryTimer();
    } else {
      this.#scheduleRetry();
    }
  }

  #leave(): void {
    this.#retryAttempts = 0;
    this.#clearRetryTimer();
    if (this.#connection !== undefined) {
      this.#log.info("no one in voice; leaving");
      this.#destroyConnection(true);
    } else if (this.#voiceChannelId !== null) {
      this.#log.info(`no one in voice; leaving ${this.#voiceChannelId}`);
      this.#leaveFn();
    }
  }

  #attachConnection(connection: VoiceConnection): void {
    connection.on("error", (error) => {
      this.#log.error("voice anchor connection error", error);
      if (this.#stopped || this.#connection !== connection) return;
      if (!this.#isAnchored()) {
        this.#scheduleRetry();
      }
    });

    connection.on("stateChange", (oldState, newState) => {
      if (this.#stopped || this.#connection !== connection) return;
      if (oldState.status === newState.status) return;
      if (
        newState.status === VoiceConnectionStatus.Ready &&
        this.#voiceChannelId === this.#channelId
      ) {
        this.#retryAttempts = 0;
        this.#clearRetryTimer();
        return;
      }
      if (
        newState.status === VoiceConnectionStatus.Signalling ||
        newState.status === VoiceConnectionStatus.Connecting
      ) {
        this.#scheduleRetry();
      }
    });

    connection.on(VoiceConnectionStatus.Disconnected, () => {
      if (this.#stopped || this.#connection !== connection) return;
      void this.#recoverDisconnect(connection);
    });

    connection.on(VoiceConnectionStatus.Destroyed, () => {
      if (this.#stopped || this.#connection !== connection) return;
      this.#connection = undefined;
      const now = this.#now();
      const untilMs = this.#activeTimeoutUntilMs(now);
      if (untilMs !== undefined) {
        this.#scheduleTimeoutRejoin(untilMs, now);
        return;
      }
      this.#scheduleRetry();
    });
  }

  async #recoverDisconnect(connection: VoiceConnection): Promise<void> {
    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, DISCONNECT_RECOVERY_WAIT_MS),
        entersState(connection, VoiceConnectionStatus.Connecting, DISCONNECT_RECOVERY_WAIT_MS),
      ]);
    } catch {
      if (this.#stopped || this.#connection !== connection) return;
      if (this.#isAnchored()) return;

      const now = this.#now();
      const untilMs = this.#activeTimeoutUntilMs(now);
      if (untilMs !== undefined) {
        this.#scheduleTimeoutRejoin(untilMs, now);
        return;
      }

      this.#log.info(`disconnected from voice channel ${this.#channelId}; rejoining`);
      this.#join();
    }
  }

  #scheduleRetry(overrideDelayMs?: number): void {
    if (this.#stopped || this.#timeoutTimer !== undefined) return;
    this.#clearRetryTimer();
    const delayMs = overrideDelayMs ?? this.#nextRetryDelayMs();
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      void this.#onRetryTimer();
    }, delayMs);
  }

  #nextRetryDelayMs(): number {
    const status = this.#connection?.state.status;
    const handshakeInFlight =
      status === VoiceConnectionStatus.Connecting ||
      (this.#voiceChannelId === this.#channelId && status === VoiceConnectionStatus.Signalling);
    if (handshakeInFlight) {
      return this.#connectingTimeoutMs;
    }
    const backoff = this.#retryBaseMs * 2 ** this.#retryAttempts;
    return Math.min(this.#retryMaxMs, backoff);
  }

  #isStoppedOrAnchored(): boolean {
    return this.#stopped || this.#isAnchored();
  }

  async #onRetryTimer(): Promise<void> {
    if (this.#stopped) return;
    if (this.#isAnchored()) {
      this.#retryAttempts = 0;
      return;
    }

    let now = this.#now();
    let untilMs = this.#activeTimeoutUntilMs(now);
    if (untilMs !== undefined) {
      this.#scheduleTimeoutRejoin(untilMs, now);
      return;
    }

    if (
      this.#retryAttempts === 0 &&
      this.#voiceChannelId !== this.#channelId &&
      this.#fetchTimeoutUntilMs !== undefined
    ) {
      try {
        this.#timedOutUntilMs = await this.#fetchTimeoutUntilMs();
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        this.#log.warn(`failed to refresh bot member timeout state: ${detail}`);
      }
      if (this.#isStoppedOrAnchored()) return;
      now = this.#now();
      untilMs = this.#activeTimeoutUntilMs(now);
      if (untilMs !== undefined) {
        this.#scheduleTimeoutRejoin(untilMs, now);
        return;
      }
    }

    this.#retryAttempts += 1;
    const connection = this.#connection;

    if (connection !== undefined && connection.state.status !== VoiceConnectionStatus.Destroyed) {
      const status = connection.state.status;
      if (this.#voiceChannelId !== null && status !== VoiceConnectionStatus.Ready) {
        this.#log.warn(
          `voice handshake stalled in ${status} (attempt ${this.#retryAttempts}); resetting connection for ${this.#channelId}`,
        );
        this.#destroyConnection(true);
        this.#scheduleRetry(this.#retryBaseMs);
        return;
      }
      if (this.#voiceChannelId === null && this.#retryAttempts >= 2) {
        this.#destroyConnection(false);
      }
    }

    this.#log.info(
      `retrying join for voice channel ${this.#channelId} (attempt ${this.#retryAttempts}, state=${this.#connection?.state.status ?? "none"})`,
    );
    this.#join();
  }

  #destroyConnection(adapterAvailable: boolean): void {
    const existing = this.#connection;
    this.#connection = undefined;
    if (existing !== undefined && existing.state.status !== VoiceConnectionStatus.Destroyed) {
      existing.destroy(adapterAvailable);
    }
  }

  #clearTimeoutTimer(): void {
    clearTimeout(this.#timeoutTimer);
    this.#timeoutTimer = undefined;
    this.#scheduledTimeoutUntilMs = undefined;
  }

  #clearRetryTimer(): void {
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
  }
}
