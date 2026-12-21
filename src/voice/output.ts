import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  VoiceConnectionStatus,
  createAudioPlayer,
  type AudioPlayer,
  type AudioResource,
  type VoiceConnection,
} from "@discordjs/voice";

const STREAM_MAX_MISSED_FRAMES = 250;

export type OutputConnection = Pick<VoiceConnection, "state" | "subscribe">;

export interface VoiceOutputDeps {
  readonly sound?: AudioPlayer;
  readonly music?: AudioPlayer;
}

// A playing sound takes the connection, which auto-pauses music until the sound ends.
export class VoiceOutput {
  readonly sound: AudioPlayer;
  readonly music: AudioPlayer;
  #connection: OutputConnection | undefined;

  constructor(deps: VoiceOutputDeps = {}) {
    this.sound =
      deps.sound ?? createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Stop } });
    this.music =
      deps.music ??
      createAudioPlayer({
        behaviors: {
          noSubscriber: NoSubscriberBehavior.Pause,
          maxMissedFrames: STREAM_MAX_MISSED_FRAMES,
        },
      });
    this.sound.on("stateChange", (oldState, newState) => {
      if (
        newState.status === AudioPlayerStatus.Idle &&
        oldState.status !== AudioPlayerStatus.Idle
      ) {
        this.#route();
      }
    });
  }

  attach(connection: OutputConnection): void {
    this.#connection = connection;
    this.#route();
  }

  connected(): boolean {
    const status = this.#connection?.state.status;
    return (
      status !== undefined &&
      status !== VoiceConnectionStatus.Destroyed &&
      status !== VoiceConnectionStatus.Disconnected
    );
  }

  ready(): boolean {
    return this.#connection?.state.status === VoiceConnectionStatus.Ready;
  }

  soundPlaying(): boolean {
    return this.sound.state.status !== AudioPlayerStatus.Idle;
  }

  playSound(resource: AudioResource): void {
    this.#connection?.subscribe(this.sound);
    this.sound.play(resource);
  }

  #route(): void {
    const connection = this.#connection;
    if (connection === undefined || connection.state.status === VoiceConnectionStatus.Destroyed) {
      return;
    }
    connection.subscribe(this.soundPlaying() ? this.sound : this.music);
  }
}
