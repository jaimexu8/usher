import {
  GuildSystemChannelFlags,
  PermissionFlagsBits,
  type Guild,
  type GuildMember,
} from "discord.js";
import type { Logger } from "../log.ts";
import { sendToChannel, type ChannelResolver } from "./channels.ts";

export const DEFAULT_WELCOME_CHANNEL = "welcome";
export const MEMBERS_SEEDED_KEY = "members_seeded";

export interface SavedMember {
  roleIds: string[];
  nickname: string | undefined;
  joinedAt: number | undefined;
}

export interface MemberLedger {
  getMember(userId: string): SavedMember | undefined;
  saveMember(userId: string, value: SavedMember): void;
  getValue(key: string): string | undefined;
  setValue(key: string, value: string): void;
}

export interface MemberHandle {
  readonly id: string;
  readonly bot: boolean;
  readonly joinedAt: number | null;
  readonly nickname: string | null;
  readonly roleIds: readonly string[];
  readonly canSetNickname: boolean;
  addRole(roleId: string, reason: string): Promise<void>;
  setNickname(nickname: string, reason: string): Promise<void>;
}

export interface MembershipDeps {
  ledger: MemberLedger;
  welcome: ChannelResolver;
  welcomeLabel: string;
  joinRoleId: string | undefined;
  canAssign: (roleId: string) => boolean;
  log: Logger;
}

const RESTORE_REASON = "restoring roles and nickname from before the member left";

export function formatWelcome(userId: string): string {
  return `Welcome <@${userId}> to little st james`;
}

export function isNewJoin(
  saved: SavedMember | undefined,
  joinedAt: number | null,
  seeded: boolean,
): boolean {
  if (saved === undefined) return seeded;
  return joinedAt !== null && (saved.joinedAt === undefined || joinedAt > saved.joinedAt);
}

export function rolesToGrant(
  savedRoleIds: readonly string[],
  joinRoleId: string | undefined,
  currentRoleIds: readonly string[],
  canAssign: (roleId: string) => boolean,
): { grant: string[]; skipped: string[] } {
  const wanted = new Set(savedRoleIds);
  if (joinRoleId !== undefined) wanted.add(joinRoleId);
  const current = new Set(currentRoleIds);
  const grant: string[] = [];
  const skipped: string[] = [];
  for (const id of wanted) {
    if (current.has(id)) continue;
    if (canAssign(id)) grant.push(id);
    else skipped.push(id);
  }
  return { grant, skipped };
}

export function memberHandle(member: GuildMember): MemberHandle {
  return {
    id: member.id,
    bot: member.user.bot,
    joinedAt: member.joinedTimestamp,
    nickname: member.nickname,
    roleIds: member.roles.cache
      .filter((role) => role.id !== member.guild.id)
      .map((role) => role.id),
    canSetNickname: member.manageable,
    addRole: async (roleId, reason) => {
      await member.roles.add(roleId, reason);
    },
    setNickname: async (nickname, reason) => {
      await member.setNickname(nickname, reason);
    },
  };
}

export function roleAssigner(guild: Guild): (roleId: string) => boolean {
  return (roleId) => {
    const me = guild.members.me;
    const role = guild.roles.cache.get(roleId);
    return (
      me !== null &&
      role !== undefined &&
      role.id !== guild.id &&
      !role.managed &&
      me.permissions.has(PermissionFlagsBits.ManageRoles) &&
      me.roles.highest.comparePositionTo(role) > 0
    );
  };
}

export class Membership {
  readonly #ledger: MemberLedger;
  readonly #welcome: ChannelResolver;
  readonly #welcomeLabel: string;
  readonly #joinRoleId: string | undefined;
  readonly #canAssign: (roleId: string) => boolean;
  readonly #log: Logger;
  #tail: Promise<void> = Promise.resolve();

  constructor(deps: MembershipDeps) {
    this.#ledger = deps.ledger;
    this.#welcome = deps.welcome;
    this.#welcomeLabel = deps.welcomeLabel;
    this.#joinRoleId = deps.joinRoleId;
    this.#canAssign = deps.canAssign;
    this.#log = deps.log;
  }

  async verify(guild: Guild): Promise<void> {
    await guild.members.fetchMe();
    if (this.#joinRoleId !== undefined && !this.#canAssign(this.#joinRoleId)) {
      this.#log.warn(
        `cannot assign join role ${this.#joinRoleId}: it must exist, not be managed, and sit below the bot's highest role, and the bot needs Manage Roles`,
      );
    }
    if (guild.members.me?.permissions.has(PermissionFlagsBits.ManageNicknames) !== true) {
      this.#log.warn("missing Manage Nicknames; nicknames will not be restored");
    }
    if (
      guild.systemChannelId !== null &&
      !guild.systemChannelFlags.has(GuildSystemChannelFlags.SuppressJoinNotifications)
    ) {
      this.#log.warn(
        "Discord's own join messages are still on; turn off Server Settings > Engagement > Send a random welcome message",
      );
    }
    const channel = await this.#welcome.resolve();
    if (channel === undefined) {
      this.#log.warn(
        `text channel ${this.#welcomeLabel} not found; welcome messages will not be sent`,
      );
    }
  }

  sync(members: Iterable<MemberHandle>): Promise<void> {
    return this.#enqueue("sync members", async () => {
      const seeded = this.#ledger.getValue(MEMBERS_SEEDED_KEY) !== undefined;
      for (const member of members) {
        if (member.bot) continue;
        if (isNewJoin(this.#ledger.getMember(member.id), member.joinedAt, seeded)) {
          await this.#admit(member);
        } else {
          this.#save(member, member.roleIds, member.nickname);
        }
      }
      this.#ledger.setValue(MEMBERS_SEEDED_KEY, "1");
    });
  }

  joined(member: MemberHandle): Promise<void> {
    if (member.bot) return this.#tail;
    return this.#enqueue(`admit ${member.id}`, async () => {
      if (!isNewJoin(this.#ledger.getMember(member.id), member.joinedAt, true)) return;
      await this.#admit(member);
    });
  }

  updated(member: MemberHandle): Promise<void> {
    if (member.bot) return this.#tail;
    return this.#enqueue(`save ${member.id}`, () => {
      this.#save(member, member.roleIds, member.nickname);
      return Promise.resolve();
    });
  }

  idle(): Promise<void> {
    return this.#tail;
  }

  #enqueue(label: string, task: () => Promise<void>): Promise<void> {
    this.#tail = this.#tail.then(task).catch((error: unknown) => {
      this.#log.error(`failed to ${label}`, error);
    });
    return this.#tail;
  }

  #save(member: MemberHandle, roleIds: readonly string[], nickname: string | null): void {
    this.#ledger.saveMember(member.id, {
      roleIds: [...roleIds],
      nickname: nickname ?? undefined,
      joinedAt: member.joinedAt ?? undefined,
    });
  }

  async #admit(member: MemberHandle): Promise<void> {
    const saved = this.#ledger.getMember(member.id);
    const { grant, skipped } = rolesToGrant(
      saved?.roleIds ?? [],
      this.#joinRoleId,
      member.roleIds,
      this.#canAssign,
    );
    if (skipped.length > 0) {
      this.#log.warn(`cannot assign roles ${skipped.join(", ")} to ${member.id}`);
    }
    const roleIds = [...member.roleIds];
    for (const roleId of grant) {
      try {
        await member.addRole(roleId, RESTORE_REASON);
        roleIds.push(roleId);
      } catch (error: unknown) {
        this.#log.error(`failed to assign role ${roleId} to ${member.id}`, error);
      }
    }

    let nickname = member.nickname;
    if (saved?.nickname !== undefined && nickname === null) {
      if (member.canSetNickname) {
        try {
          await member.setNickname(saved.nickname, RESTORE_REASON);
          nickname = saved.nickname;
        } catch (error: unknown) {
          this.#log.error(`failed to restore nickname for ${member.id}`, error);
        }
      } else {
        this.#log.warn(`cannot restore nickname for ${member.id}`);
      }
    }

    this.#save(member, roleIds, nickname);

    const sent = await sendToChannel(this.#welcome, {
      content: formatWelcome(member.id),
      allowedMentions: { users: [member.id] },
    });
    if (!sent) {
      this.#log.warn(`cannot welcome ${member.id}: text channel ${this.#welcomeLabel} not found`);
    }
  }
}
