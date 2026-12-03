import { escapeMarkdown } from "discord.js";
import type { Logger } from "../log.ts";
import type { Player } from "../mc/server.ts";
import { sendToChannel, type ChannelResolver } from "./channels.ts";

export const DEFAULT_PLAYER_LOG_CHANNEL = "player-log";

export const JOIN_ANNOUNCE_COOLDOWN_MS = 6 * 60 * 60 * 1_000;
export const DEATH_ANNOUNCE_COOLDOWN_MS = 10 * 60 * 1_000;
export const DEATH_STREAK_LIMIT = 2;
const RECENT_DEATHS_KEY = "recent_death_player_ids";

export type PlayerLogEvent =
  { type: "joined" } | { type: "left" } | { type: "died"; cause: string };

export interface Announcements {
  joinedAt: number | undefined;
  diedAt: number | undefined;
  leavePending: boolean;
}

export interface AnnouncementLedger {
  getAnnouncements(playerId: string): Announcements;
  setAnnouncements(playerId: string, value: Announcements): void;
  getValue(key: string): string | undefined;
  setValue(key: string, value: string): void;
}

export interface PlayerLogDeps {
  channel: ChannelResolver;
  channelLabel: string;
  face: (player: Player) => string;
  prepareFace?: (player: Player, event: PlayerLogEvent) => Promise<void>;
  ledger: AnnouncementLedger;
  log: Logger;
}

export function gateAnnouncement(
  previous: Announcements,
  event: PlayerLogEvent,
  at: number,
): { post: boolean; next: Announcements } {
  switch (event.type) {
    case "joined": {
      const post =
        previous.joinedAt === undefined || at - previous.joinedAt >= JOIN_ANNOUNCE_COOLDOWN_MS;
      return {
        post,
        next: { ...previous, joinedAt: post ? at : previous.joinedAt, leavePending: post },
      };
    }
    case "left":
      return { post: previous.leavePending, next: { ...previous, leavePending: false } };
    case "died": {
      const post =
        previous.diedAt === undefined || at - previous.diedAt >= DEATH_ANNOUNCE_COOLDOWN_MS;
      return { post, next: { ...previous, diedAt: post ? at : previous.diedAt } };
    }
  }
}

export function extendsDeathStreak(recent: readonly string[], playerId: string): boolean {
  return recent.length >= DEATH_STREAK_LIMIT && recent.every((id) => id === playerId);
}

function describe(event: PlayerLogEvent): string {
  switch (event.type) {
    case "joined":
      return "joined the game";
    case "left":
      return "left the game";
    case "died":
      return escapeMarkdown(event.cause);
  }
}

export function formatPlayerLog(player: Player, event: PlayerLogEvent, face: string): string {
  const prefix = face === "" ? "" : `${face} `;
  return `${prefix}**${escapeMarkdown(player.name)}** ${describe(event)}`;
}

export class PlayerLog {
  readonly #channel: ChannelResolver;
  readonly #channelLabel: string;
  readonly #face: (player: Player) => string;
  readonly #prepareFace: ((player: Player, event: PlayerLogEvent) => Promise<void>) | undefined;
  readonly #ledger: AnnouncementLedger;
  readonly #log: Logger;
  #tail: Promise<void> = Promise.resolve();
  #disposed = false;

  constructor(deps: PlayerLogDeps) {
    this.#channel = deps.channel;
    this.#channelLabel = deps.channelLabel;
    this.#face = deps.face;
    this.#prepareFace = deps.prepareFace;
    this.#ledger = deps.ledger;
    this.#log = deps.log;
  }

  async verify(): Promise<void> {
    const channel = await this.#channel.resolve();
    if (channel === undefined) {
      this.#log.warn(
        `text channel ${this.#channelLabel} not found; player events will not be logged until it exists`,
      );
      return;
    }
    const label = channel.name === undefined ? channel.id : `#${channel.name} (${channel.id})`;
    this.#log.info(`logging player events to ${label}`);
  }

  record(player: Player, event: PlayerLogEvent, at: number): void {
    if (this.#disposed) return;
    const recentDeaths = event.type === "died" ? this.#recentDeaths() : [];
    if (event.type === "died" && extendsDeathStreak(recentDeaths, player.id)) return;
    const { post, next } = gateAnnouncement(this.#ledger.getAnnouncements(player.id), event, at);
    this.#ledger.setAnnouncements(player.id, next);
    if (!post) return;
    if (event.type === "died") {
      const updated = [...recentDeaths, player.id].slice(-DEATH_STREAK_LIMIT);
      this.#ledger.setValue(RECENT_DEATHS_KEY, JSON.stringify(updated));
    }
    const prepared = this.#prepareFace?.(player, event).catch((error: unknown) => {
      this.#log.warn(`failed to prepare face for ${player.name}: ${String(error)}`);
    });
    const run = async () => {
      await prepared;
      if (this.#disposed) return;
      await this.#post(player, event);
    };
    this.#tail = this.#tail.then(run, run).catch((error: unknown) => {
      this.#log.error(`failed to log ${player.name} (${event.type})`, error);
    });
  }

  idle(): Promise<void> {
    return this.#tail;
  }

  dispose(): void {
    this.#disposed = true;
  }

  #recentDeaths(): string[] {
    const stored = this.#ledger.getValue(RECENT_DEATHS_KEY);
    return stored === undefined ? [] : (JSON.parse(stored) as string[]);
  }

  async #post(player: Player, event: PlayerLogEvent): Promise<void> {
    const sent = await sendToChannel(this.#channel, {
      content: formatPlayerLog(player, event, this.#face(player)),
      allowedMentions: { parse: [] },
    });
    if (!sent) {
      this.#log.warn(
        `cannot log ${player.name} (${event.type}): text channel ${this.#channelLabel} not found`,
      );
    }
  }
}
