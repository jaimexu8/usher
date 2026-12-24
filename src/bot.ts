import { join } from "node:path";
import type { Server as HttpServer } from "node:http";
import {
  ActivityType,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  type Guild,
  type GuildMember,
  type PresenceStatusData,
} from "discord.js";
import { StreamType, createAudioResource } from "@discordjs/voice";
import { startAlertHttp } from "./alert-http.ts";
import { Coalescer } from "./coalescer.ts";
import type { Config } from "./config.ts";
import { commandDefinitions, Commands } from "./discord/commands.ts";
import { counterName, CounterChannel, isChannelRename } from "./discord/counter.ts";
import { Faces } from "./discord/faces.ts";
import { createTextChannelResolver } from "./discord/channels.ts";
import { memberHandle, Membership, roleAssigner } from "./discord/members.ts";
import { PlayerLog } from "./discord/player-log.ts";
import { renderStatus, StatusMessage, type StatusContext } from "./discord/status.ts";
import { LEVELING_CONFIG } from "./leveling/config.ts";
import { LevelingService } from "./leveling/service.ts";
import type { Logger } from "./log.ts";
import { LogTailer, parseDeathLine } from "./mc/death-log.ts";
import { LagMonitor } from "./mc/lag-monitor.ts";
import { ServerPower } from "./mc/power.ts";
import { sendRconCommand } from "./mc/rcon.ts";
import { RpcClient } from "./mc/rpc.ts";
import { MinecraftServer, STOPPING, type Player, type ServerSnapshot } from "./mc/server.ts";
import { Store } from "./store.ts";
import { VoiceRecorder } from "./voice/recorder.ts";
import { Transcriber } from "./voice/transcriber.ts";
import { startVoiceControl } from "./voice/control-http.ts";
import { audioStream } from "./voice/ffmpeg.ts";
import { opusWithLiveGain } from "./voice/live-volume.ts";
import { MusicPlayer } from "./voice/music.ts";
import { VoiceOutput } from "./voice/output.ts";
import { readRecordingEnabled } from "./voice/settings.ts";
import { Soundboard } from "./voice/soundboard.ts";
import { YoutubeAudio } from "./voice/youtube.ts";

const TOUCH_INTERVAL_MS = 60_000;

interface ExtraGuildOnboarding {
  readonly guildId: string;
  readonly firstJoinRoleId: string;
  readonly firstJoinNicknames: readonly string[];
}

const EXTRA_GUILD_ONBOARDING: readonly ExtraGuildOnboarding[] = [
  {
    guildId: "401520007227506698",
    firstJoinRoleId: "404406796346982400",
    firstJoinNicknames: ["demarcus cousins", "lamelo ball", "ja morant"],
  },
];

interface Presence {
  status: PresenceStatusData;
  text: string;
}

export class Bot {
  readonly #config: Config;
  readonly #log: Logger;
  readonly #store: Store;
  readonly #client: Client;
  readonly #rpc: RpcClient;
  readonly #server: MinecraftServer;
  #faces: Faces | undefined;
  #counter: CounterChannel | undefined;
  #status: StatusMessage | undefined;
  #playerLog: PlayerLog | undefined;
  readonly #memberships = new Map<string, Membership>();
  #leveling: LevelingService | undefined;
  #soundboard: Soundboard | undefined;
  #music: MusicPlayer | undefined;
  #recorder: VoiceRecorder | undefined;
  #transcriber: Transcriber | undefined;
  #presence: Coalescer<Presence> | undefined;
  #lagMonitor: LagMonitor | undefined;
  #deathLog: LogTailer | undefined;
  #alertHttp: HttpServer | undefined;
  #voiceControl: HttpServer | undefined;
  #touchTimer: NodeJS.Timeout | undefined;
  #shuttingDown = false;

  constructor(config: Config, log: Logger) {
    this.#config = config;
    this.#log = log;
    this.#store = new Store(join(config.dataDir, "usher.db"));
    this.#client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.GuildVoiceStates,
      ],
      partials: [Partials.Message, Partials.Channel, Partials.Reaction],
      allowedMentions: { parse: [] },
      rest: { rejectOnRateLimit: (data) => isChannelRename(data) },
    });
    this.#rpc = new RpcClient({
      url: config.managementUrl,
      secret: config.managementSecret,
      log: log.child("mc"),
    });
    this.#server = new MinecraftServer(this.#rpc, log.child("mc"));
  }

  async start(): Promise<void> {
    const client = this.#client;
    const ready = new Promise<Client<true>>((resolve) => client.once(Events.ClientReady, resolve));
    await client.login(this.#config.discordToken);
    const readyClient = await ready;
    this.#log.info(`logged in to Discord as ${readyClient.user.tag}`);

    const guild = await readyClient.guilds.fetch(this.#config.guildId);
    await this.#checkChannels(readyClient);
    await guild.commands.set(commandDefinitions());

    const faces = new Faces(readyClient, this.#store, fetch, this.#log.child("faces"));
    await faces.prune();
    this.#faces = faces;
    this.#counter = new CounterChannel(
      readyClient,
      this.#config.counterChannelId,
      this.#log.child("counter"),
    );
    this.#status = new StatusMessage(
      readyClient,
      this.#config.statusChannelId,
      this.#store,
      this.#log.child("status"),
    );
    this.#playerLog = new PlayerLog({
      channel: createTextChannelResolver(readyClient, this.#config.guildId, {
        channelId: this.#config.joinFeedChannelId,
        channelName: this.#config.playerLogChannelName,
      }),
      channelLabel: this.#config.joinFeedChannelId ?? `#${this.#config.playerLogChannelName}`,
      face: (player) => faces.emoji(player),
      prepareFace: (player, event) => this.#refreshFace(player, event.type === "joined"),
      ledger: this.#store,
      log: this.#log.child("player-log"),
    });
    await this.#playerLog.verify();
    await this.#startMembership(readyClient, guild);
    await this.#startExtraMemberships(readyClient);
    await this.#startLeveling(readyClient);
    this.#presence = new Coalescer<Presence>({
      limit: { count: 4, windowMs: 20_000 },
      equals: (a, b) => a.status === b.status && a.text === b.text,
      onError: (error) => {
        this.#log.error("failed to set presence", error);
      },
      apply: (presence) => {
        readyClient.user.setPresence({
          status: presence.status,
          activities: [{ type: ActivityType.Custom, name: "status", state: presence.text }],
        });
        return Promise.resolve();
      },
    });

    if (this.#config.rcon !== undefined) {
      const rcon = this.#config.rcon;
      this.#lagMonitor = new LagMonitor({
        execRcon: (command) => sendRconCommand(rcon, command),
        getPlayers: () => this.#server.snapshot.players,
        isOnline: () => this.#server.snapshot.online,
        adminLog: (text) => {
          this.#adminLog(text);
        },
        log: this.#log.child("lag"),
        threshold: this.#config.tpsAlertThreshold,
        pollIntervalMs: this.#config.tpsCheckIntervalMs,
        cooldownMs: this.#config.tpsAlertCooldownMs,
        sparkActivityPath: this.#config.sparkActivityPath,
      });
    }

    const commands = new Commands({
      server: this.#server,
      store: this.#store,
      faces,
      status: {
        serverName: this.#config.serverName,
        javaAddress: this.#config.javaAddress,
        bedrockAddress: this.#config.bedrockAddress,
      },
      adminLog: (text) => {
        this.#adminLog(text);
      },
      captureHealth:
        this.#lagMonitor === undefined
          ? undefined
          : () => {
              if (this.#lagMonitor === undefined) {
                return Promise.reject(new Error("lag monitor unavailable"));
              }
              return this.#lagMonitor.captureHealthReport();
            },
      power:
        this.#config.containerUrl === undefined
          ? undefined
          : new ServerPower(this.#config.containerUrl),
      log: this.#log.child("commands"),
    });
    client.on(Events.InteractionCreate, (interaction) => {
      if (interaction.guildId !== this.#config.guildId) return;
      const handled = interaction.isChatInputCommand()
        ? commands.run(interaction)
        : interaction.isAutocomplete()
          ? commands.autocomplete(interaction)
          : undefined;
      handled?.catch((error: unknown) => {
        this.#log.error("interaction failed", error);
      });
    });

    this.#wireServer();
    this.#rpc.start();
    this.#lagMonitor?.start();
    if (this.#config.serverLogPath !== undefined) {
      this.#deathLog = new LogTailer({
        path: this.#config.serverLogPath,
        onLine: (line) => {
          this.#onLogLine(line);
        },
        log: this.#log.child("deaths"),
      });
      await this.#deathLog.start();
    }
    if (this.#config.alertHttp !== undefined) {
      if (this.#config.adminLogChannelId === undefined) {
        throw new Error("ALERT_TOKEN requires ADMIN_LOG_CHANNEL_ID");
      }
      this.#alertHttp = await startAlertHttp({
        ...this.#config.alertHttp,
        post: (content) => this.#postAdminLog(content),
        log: this.#log.child("alert-http"),
      });
    }
    this.#touchTimer = setInterval(() => {
      this.#store.touch(this.#server.snapshot.players, Date.now());
    }, TOUCH_INTERVAL_MS);
  }

  async stop(): Promise<void> {
    if (this.#shuttingDown) return;
    this.#shuttingDown = true;
    clearInterval(this.#touchTimer);
    this.#touchTimer = undefined;
    this.#music?.stop();
    this.#soundboard?.stop();
    await this.#recorder?.stop();
    await this.#transcriber?.stop();
    this.#leveling?.stop();
    this.#lagMonitor?.stop();
    this.#deathLog?.stop();
    for (const server of [this.#alertHttp, this.#voiceControl]) {
      if (server === undefined) continue;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error !== undefined) reject(error);
          else resolve();
        });
      });
    }
    this.#alertHttp = undefined;
    this.#voiceControl = undefined;
    this.#store.touch(this.#server.snapshot.players, Date.now());
    this.#rpc.stop();
    this.#counter?.dispose();
    this.#presence?.dispose();
    await this.#status?.idle();
    this.#status?.dispose();
    await this.#playerLog?.idle();
    this.#playerLog?.dispose();
    await Promise.all([...this.#memberships.values()].map((membership) => membership.idle()));
    await this.#client.destroy();
    this.#store.close();
  }

  async #startMembership(client: Client<true>, guild: Guild): Promise<void> {
    const membership = new Membership({
      ledger: this.#store,
      welcome: createTextChannelResolver(client, guild.id, {
        channelId: undefined,
        channelName: this.#config.welcomeChannelName,
      }),
      welcomeLabel: `#${this.#config.welcomeChannelName}`,
      joinRoleId: this.#config.joinRoleId,
      canAssign: roleAssigner(guild),
      log: this.#log.child("members"),
    });
    await this.#attachMembership(client, guild, membership);
  }

  async #startExtraMemberships(client: Client<true>): Promise<void> {
    const extraByGuild = new Map<string, ExtraGuildOnboarding>();
    for (const onboarding of EXTRA_GUILD_ONBOARDING) {
      if (onboarding.guildId === this.#config.guildId) continue;
      extraByGuild.set(onboarding.guildId, onboarding);
      let extraGuild = client.guilds.cache.get(onboarding.guildId);
      if (extraGuild === undefined) {
        try {
          extraGuild = await client.guilds.fetch(onboarding.guildId);
        } catch {
          this.#log.warn(`guild ${onboarding.guildId} not joined yet; waiting for invite`);
          continue;
        }
      }
      await this.#startExtraMembership(client, extraGuild, onboarding);
    }
    if (extraByGuild.size > 0) {
      client.on(Events.GuildCreate, (joinedGuild) => {
        const onboarding = extraByGuild.get(joinedGuild.id);
        if (onboarding === undefined || this.#shuttingDown) return;
        if (this.#memberships.has(joinedGuild.id)) return;
        void this.#startExtraMembership(client, joinedGuild, onboarding).catch((error: unknown) => {
          this.#log.error(`failed to start membership for guild ${joinedGuild.id}`, error);
        });
      });
    }
  }

  async #startExtraMembership(
    client: Client<true>,
    guild: Guild,
    onboarding: ExtraGuildOnboarding,
  ): Promise<void> {
    const membership = new Membership({
      ledger: this.#store.guildLedger(guild.id),
      firstJoinRoleId: onboarding.firstJoinRoleId,
      firstJoinNicknames: onboarding.firstJoinNicknames,
      listNicknames: () =>
        guild.members.cache.filter((member) => !member.user.bot).map((member) => member.nickname),
      canAssign: roleAssigner(guild),
      log: this.#log.child(`members:${guild.id}`),
    });
    await this.#attachMembership(client, guild, membership);
  }

  async #attachMembership(
    client: Client<true>,
    guild: Guild,
    membership: Membership,
  ): Promise<void> {
    this.#memberships.set(guild.id, membership);
    await membership.verify(guild);
    const ours = (member: GuildMember) => member.guild.id === guild.id && !this.#shuttingDown;
    client.on(Events.GuildMemberAdd, (member) => {
      if (ours(member)) void membership.joined(memberHandle(member));
    });
    client.on(Events.GuildMemberUpdate, (_old, member) => {
      if (ours(member)) void membership.updated(memberHandle(member));
    });
    const members = await guild.members.fetch();
    void membership.sync(members.map(memberHandle));
  }

  async #startLeveling(client: Client<true>): Promise<void> {
    if (LEVELING_CONFIG.guildId === this.#config.guildId) return;
    let guild = client.guilds.cache.get(LEVELING_CONFIG.guildId);
    if (guild === undefined) {
      try {
        guild = await client.guilds.fetch(LEVELING_CONFIG.guildId);
      } catch {
        this.#log.warn(`leveling guild ${LEVELING_CONFIG.guildId} not joined yet`);
        return;
      }
    }
    const output = new VoiceOutput();
    const soundboard = new Soundboard({ output, log: this.#log.child("sounds") });
    const musicLog = this.#log.child("music");
    const audio = new YoutubeAudio({ log: musicLog });
    const music = new MusicPlayer({
      player: output.music,
      createResource: (track, { startMs, gain }) =>
        createAudioResource(
          opusWithLiveGain(
            audioStream(audio.stream(track.id), track.id, musicLog, { startMs, output: "pcm" }),
            gain,
          ),
          { inputType: StreamType.Opus, metadata: track },
        ),
      isConnected: () => output.connected(),
      prepare: (id) => {
        audio.prepare(id);
      },
      log: musicLog,
    });
    const clips = this.#store.voice();
    const transcriber =
      this.#config.whisperUrl === undefined
        ? undefined
        : new Transcriber({
            store: clips,
            incomingDir: this.#config.incomingDir,
            recordingsDir: this.#config.recordingsDir,
            whisperUrl: this.#config.whisperUrl,
            log: this.#log.child("transcriber"),
          });
    const recorder = new VoiceRecorder({
      dir: this.#config.incomingDir,
      enabled: readRecordingEnabled(this.#store),
      log: this.#log.child("recorder"),
      isBot: (userId) => client.users.cache.get(userId)?.bot ?? false,
      username: (userId) => client.users.cache.get(userId)?.username ?? "unknown",
      onClip: (clip) => {
        const user = client.users.cache.get(clip.userId);
        clips.queueClip(
          {
            ...clip,
            username: user?.username ?? "unknown",
            avatarUrl: user?.displayAvatarURL({ extension: "png", size: 128 }),
          },
          Date.now(),
        );
        transcriber?.notify();
      },
    });
    this.#transcriber = transcriber;
    this.#soundboard = soundboard;
    this.#music = music;
    this.#recorder = recorder;
    const service = new LevelingService({
      client,
      guild,
      store: this.#store.leveling(),
      config: LEVELING_CONFIG,
      log: this.#log.child(`leveling:${guild.id}`),
      onVoiceConnection: (connection) => {
        output.attach(connection);
        music.wake();
        recorder.attach(connection.receiver);
      },
    });
    await service.start();
    this.#leveling = service;
    this.#log.info(`voice recording is ${recorder.enabled ? "on" : "off"}`);
    transcriber?.start();
    if (this.#config.voiceControl !== undefined) {
      this.#voiceControl = await startVoiceControl({
        ...this.#config.voiceControl,
        soundsDir: this.#config.soundsDir,
        soundboard,
        music,
        applySettings: () => {
          const enabled = readRecordingEnabled(this.#store);
          if (enabled === recorder.enabled) return;
          recorder.setEnabled(enabled);
          this.#log.info(`voice recording turned ${enabled ? "on" : "off"}`);
        },
        log: this.#log.child("voice-control"),
      });
    }
  }

  async #checkChannels(client: Client<true>): Promise<void> {
    const { counterChannelId, statusChannelId, adminLogChannelId, joinFeedChannelId } =
      this.#config;
    const expect = async (id: string, label: string, voice: boolean) => {
      const channel = await client.channels.fetch(id);
      if (channel === null || !("guildId" in channel) || channel.guildId !== this.#config.guildId) {
        throw new Error(`${label} ${id} is not a channel in guild ${this.#config.guildId}`);
      }
      const isVoice =
        channel.type === ChannelType.GuildVoice || channel.type === ChannelType.GuildStageVoice;
      if (isVoice !== voice || (!voice && !channel.isSendable())) {
        throw new Error(`${label} ${id} must be a ${voice ? "voice" : "text"} channel`);
      }
    };
    await expect(counterChannelId, "COUNTER_CHANNEL_ID", true);
    await expect(statusChannelId, "STATUS_CHANNEL_ID", false);
    if (adminLogChannelId !== undefined)
      await expect(adminLogChannelId, "ADMIN_LOG_CHANNEL_ID", false);
    if (joinFeedChannelId !== undefined)
      await expect(joinFeedChannelId, "JOIN_FEED_CHANNEL_ID", false);
  }

  #wireServer(): void {
    const server = this.#server;
    server.on("sync", (snapshot) => {
      this.#store.reconcile(snapshot.players, Date.now());
      this.#render();
      for (const player of snapshot.players) void this.#refreshFace(player);
    });
    server.on("joined", (player) => {
      this.#store.recordJoin(player, Date.now());
      this.#render();
      this.#playerLog?.record(player, { type: "joined" }, Date.now());
    });
    server.on("left", (player) => {
      this.#store.recordLeave(player, Date.now());
      this.#render();
      this.#playerLog?.record(player, { type: "left" }, Date.now());
    });
    server.on("started", () => {
      this.#adminLog("Minecraft server is online.");
    });
    server.on("stopping", () => {
      this.#adminLog("Minecraft server is stopping.");
    });
    server.on("offline", (reason) => {
      if (this.#shuttingDown) return;
      this.#store.closeAllSessions(Date.now());
      this.#render();
      if (reason !== STOPPING) this.#adminLog(`Cannot reach the Minecraft server: ${reason}`);
    });
  }

  #onLogLine(line: string): void {
    const death = parseDeathLine(line);
    if (death === undefined) return;
    const player = this.#server.findOnline(death.name) ?? this.#store.findPlayer(death.name);
    if (player === undefined) return;
    this.#playerLog?.record(
      { id: player.id, name: player.name },
      { type: "died", cause: death.cause },
      Date.now(),
    );
  }

  async #refreshFace(player: Player, force = false): Promise<void> {
    const changed = await this.#faces?.refresh(player, force);
    if (changed === true) this.#render();
  }

  #statusContext(): StatusContext {
    return {
      serverName: this.#config.serverName,
      javaAddress: this.#config.javaAddress,
      bedrockAddress: this.#config.bedrockAddress,
      face: (player) => this.#faces?.emoji(player) ?? "",
      sessionStart: (player) => this.#store.getPlayer(player.id)?.sessionStart,
    };
  }

  #render(): void {
    if (this.#shuttingDown) return;
    const snapshot: ServerSnapshot = this.#server.snapshot;
    this.#counter?.update(snapshot);
    this.#status?.update(renderStatus(snapshot, this.#statusContext()));
    this.#presence?.set({
      status: snapshot.online ? "online" : "idle",
      text: counterName(snapshot, this.#config.javaAddress),
    });
  }

  #adminLog(text: string): void {
    void this.#postAdminLog(text).catch((error: unknown) => {
      this.#log.error("failed to post admin log", error);
    });
  }

  async #postAdminLog(text: string): Promise<void> {
    const channelId = this.#config.adminLogChannelId;
    this.#log.info(`admin log: ${text}`);
    if (channelId === undefined) throw new Error("ADMIN_LOG_CHANNEL_ID is not set");
    const channel = await this.#client.channels.fetch(channelId);
    if (channel?.isSendable() !== true) throw new Error(`cannot send to channel ${channelId}`);
    await channel.send({ content: text, allowedMentions: { parse: [] } });
  }
}
