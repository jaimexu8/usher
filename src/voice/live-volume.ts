import { Readable } from "node:stream";
import OpusScript from "opusscript";

const SAMPLE_RATE = 48_000;
const CHANNELS = 2;
const BYTES_PER_SAMPLE = 2;
export const FRAME_SAMPLES = 960;
export const FRAME_BYTES = FRAME_SAMPLES * CHANNELS * BYTES_PER_SAMPLE;
const BITRATE = 96_000;

function applyGain(frame: Buffer, from: number, to: number): Buffer {
  if (from === 1 && to === 1) return frame;
  const out = Buffer.allocUnsafe(FRAME_BYTES);
  for (let sample = 0; sample < FRAME_SAMPLES; sample += 1) {
    const gain = from + ((to - from) * sample) / FRAME_SAMPLES;
    for (let channel = 0; channel < CHANNELS; channel += 1) {
      const offset = (sample * CHANNELS + channel) * BYTES_PER_SAMPLE;
      const value = Math.round(frame.readInt16LE(offset) * gain);
      out.writeInt16LE(Math.max(-32_768, Math.min(32_767, value)), offset);
    }
  }
  return out;
}

class LiveGainEncoder extends Readable {
  readonly #pcm: Readable;
  readonly #gain: () => number;
  readonly #encoder = new OpusScript(SAMPLE_RATE, CHANNELS, OpusScript.Application.AUDIO);
  #lastGain: number;
  #wanted = false;
  #ended = false;

  constructor(pcm: Readable, gain: () => number) {
    super({ objectMode: true, highWaterMark: 1 });
    this.#pcm = pcm;
    this.#gain = gain;
    this.#lastGain = gain();
    this.#encoder.setBitrate(BITRATE);
    pcm.on("readable", () => {
      this.#pump();
    });
    pcm.once("end", () => {
      this.#ended = true;
      this.#pump();
    });
    pcm.once("error", (error) => this.destroy(error));
  }

  override _read(): void {
    this.#wanted = true;
    this.#pump();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.#pcm.destroy();
    this.#encoder.delete();
    callback(error);
  }

  #pump(): void {
    while (this.#wanted && !this.destroyed) {
      const read = this.#pcm.read(FRAME_BYTES) as Buffer | null;
      if (read === null) {
        if (this.#ended) {
          this.#wanted = false;
          this.push(null);
        }
        return;
      }
      const frame =
        read.length === FRAME_BYTES
          ? read
          : Buffer.concat([read, Buffer.alloc(FRAME_BYTES - read.length)]);
      const gain = this.#gain();
      const packet = this.#encoder.encode(applyGain(frame, this.#lastGain, gain), FRAME_SAMPLES);
      this.#lastGain = gain;
      this.#wanted = this.push(packet);
    }
  }
}

// Gain is applied as each 20 ms packet is requested, so a change is heard within a frame or two.
export function opusWithLiveGain(pcm: Readable, gain: () => number): Readable {
  return new LiveGainEncoder(pcm, gain);
}
