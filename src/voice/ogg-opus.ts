const SAMPLE_RATE = 48_000;
const MAX_SEGMENTS_PER_PAGE = 255;
const PACKETS_PER_PAGE = 50;

export const OPUS_SILENCE_FRAME = Buffer.from([0xf8, 0xff, 0xfe]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let value = i << 24;
    for (let bit = 0; bit < 8; bit++) {
      value = value & 0x80000000 ? (value << 1) ^ 0x04c11db7 : value << 1;
    }
    table[i] = value >>> 0;
  }
  return table;
})();

function oggCrc(data: Buffer): number {
  let crc = 0;
  for (const byte of data) {
    crc = ((crc << 8) ^ (CRC_TABLE[((crc >>> 24) ^ byte) & 0xff] ?? 0)) >>> 0;
  }
  return crc;
}

const SILK_FRAME_SAMPLES = [480, 960, 1920, 2880];
const HYBRID_FRAME_SAMPLES = [480, 960];
const CELT_FRAME_SAMPLES = [120, 240, 480, 960];

export function opusPacketSamples(packet: Buffer): number {
  const toc = packet[0];
  if (toc === undefined) return 0;
  const config = toc >> 3;
  const frameSamples =
    config < 12
      ? SILK_FRAME_SAMPLES[config & 3]
      : config < 16
        ? HYBRID_FRAME_SAMPLES[config & 1]
        : CELT_FRAME_SAMPLES[config & 3];
  const code = toc & 3;
  const frameCount = code === 0 ? 1 : code === 3 ? (packet[1] ?? 0) & 0x3f : 2;
  return (frameSamples ?? 0) * frameCount;
}

function lacing(length: number): number[] {
  const values = new Array<number>(Math.floor(length / 255)).fill(255);
  values.push(length % 255);
  return values;
}

function opusHead(channels: number): Buffer {
  const head = Buffer.alloc(19);
  head.write("OpusHead", 0, "ascii");
  head.writeUInt8(1, 8);
  head.writeUInt8(channels, 9);
  head.writeUInt16LE(0, 10);
  head.writeUInt32LE(SAMPLE_RATE, 12);
  head.writeInt16LE(0, 16);
  head.writeUInt8(0, 18);
  return head;
}

function opusTags(vendor: string): Buffer {
  const vendorBytes = Buffer.from(vendor, "utf8");
  const tags = Buffer.alloc(8 + 4 + vendorBytes.length + 4);
  tags.write("OpusTags", 0, "ascii");
  tags.writeUInt32LE(vendorBytes.length, 8);
  vendorBytes.copy(tags, 12);
  tags.writeUInt32LE(0, 12 + vendorBytes.length);
  return tags;
}

export class OggOpusWriter {
  readonly #serial: number;
  readonly #pages: Buffer[] = [];
  #pending: Buffer[] = [];
  #sequence = 0;
  #granule = 0;
  #finished = false;

  constructor(options: { serial?: number; channels?: number; vendor?: string } = {}) {
    this.#serial = (options.serial ?? Math.floor(Math.random() * 0x1_0000_0000)) >>> 0;
    this.#writePage([opusHead(options.channels ?? 2)], 0, 0x02);
    this.#writePage([opusTags(options.vendor ?? "usher")], 0, 0);
  }

  get durationMs(): number {
    const pendingSamples = this.#pending.reduce((sum, p) => sum + opusPacketSamples(p), 0);
    return ((this.#granule + pendingSamples) * 1_000) / SAMPLE_RATE;
  }

  addPacket(packet: Buffer): void {
    if (this.#finished) throw new Error("OggOpusWriter already finished");
    if (packet.length === 0) return;
    const segments = this.#pending.reduce((sum, p) => sum + lacing(p.length).length, 0);
    if (segments + lacing(packet.length).length > MAX_SEGMENTS_PER_PAGE) {
      this.#flush(0);
    }
    this.#pending.push(packet);
    if (this.#pending.length >= PACKETS_PER_PAGE) {
      this.#flush(0);
    }
  }

  finish(): Buffer {
    if (!this.#finished) {
      this.#finished = true;
      this.#flush(0x04);
    }
    return Buffer.concat(this.#pages);
  }

  #flush(flags: number): void {
    if (this.#pending.length === 0 && flags === 0) return;
    for (const packet of this.#pending) {
      this.#granule += opusPacketSamples(packet);
    }
    const packets = this.#pending;
    this.#pending = [];
    this.#writePage(packets, this.#granule, flags);
  }

  #writePage(packets: readonly Buffer[], granule: number, flags: number): void {
    const segmentTable = packets.flatMap((packet) => lacing(packet.length));
    const header = Buffer.alloc(27 + segmentTable.length);
    header.write("OggS", 0, "ascii");
    header.writeUInt8(0, 4);
    header.writeUInt8(flags, 5);
    header.writeBigInt64LE(BigInt(granule), 6);
    header.writeUInt32LE(this.#serial, 14);
    header.writeUInt32LE(this.#sequence, 18);
    header.writeUInt32LE(0, 22);
    header.writeUInt8(segmentTable.length, 26);
    Buffer.from(segmentTable).copy(header, 27);
    const page = Buffer.concat([header, ...packets]);
    page.writeUInt32LE(oggCrc(page), 22);
    this.#pages.push(page);
    this.#sequence += 1;
  }
}

export class OggParseError extends Error {}

export interface OggOpusStream {
  readonly channels: number;
  readonly packets: Buffer[];
}

export function readOggOpus(data: Buffer): OggOpusStream {
  const packets: Buffer[] = [];
  let partial: Buffer[] = [];
  let offset = 0;
  while (offset < data.length) {
    if (data.toString("ascii", offset, offset + 4) !== "OggS" || offset + 27 > data.length) {
      throw new OggParseError(`no Ogg page at byte ${offset}`);
    }
    const segmentCount = data.readUInt8(offset + 26);
    const tableEnd = offset + 27 + segmentCount;
    if (tableEnd > data.length) throw new OggParseError(`truncated page at byte ${offset}`);
    let bodyOffset = tableEnd;
    for (let i = 0; i < segmentCount; i++) {
      const length = data.readUInt8(offset + 27 + i);
      if (bodyOffset + length > data.length) {
        throw new OggParseError(`truncated page at byte ${offset}`);
      }
      partial.push(data.subarray(bodyOffset, bodyOffset + length));
      bodyOffset += length;
      if (length < 255) {
        packets.push(Buffer.concat(partial));
        partial = [];
      }
    }
    offset = bodyOffset;
  }
  const head = packets[0];
  if (head?.toString("ascii", 0, 8) !== "OpusHead" || head.length < 19) {
    throw new OggParseError("missing OpusHead");
  }
  if (packets[1]?.toString("ascii", 0, 8) !== "OpusTags") {
    throw new OggParseError("missing OpusTags");
  }
  return { channels: head.readUInt8(9), packets: packets.slice(2) };
}

export function trimOggOpus(
  data: Buffer,
  startMs: number,
  endMs: number,
): { data: Buffer; durationMs: number } {
  const { channels, packets } = readOggOpus(data);
  const writer = new OggOpusWriter({ channels });
  let atMs = 0;
  for (const packet of packets) {
    const packetMs = (opusPacketSamples(packet) * 1_000) / SAMPLE_RATE;
    if (atMs + packetMs > startMs && atMs < endMs) writer.addPacket(packet);
    atMs += packetMs;
  }
  return { durationMs: writer.durationMs, data: writer.finish() };
}
