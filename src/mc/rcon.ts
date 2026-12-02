import { createConnection } from "node:net";

const PACKET_TYPE_RESPONSE = 0;
const PACKET_TYPE_COMMAND = 2;
const PACKET_TYPE_AUTH = 3;

const AUTH_REQUEST_ID = 1;
const CMD_REQUEST_ID = 2;
const SENTINEL_REQUEST_ID = 3;

export interface RconOptions {
  host: string;
  port: number;
  password: string;
  timeoutMs?: number;
}

export class RconError extends Error {}

function encodePacket(id: number, type: number, body: string): Buffer {
  const bodyBuf = Buffer.from(body, "utf8");
  const length = 4 + 4 + bodyBuf.length + 2;
  const buf = Buffer.alloc(4 + length);
  buf.writeInt32LE(length, 0);
  buf.writeInt32LE(id, 4);
  buf.writeInt32LE(type, 8);
  bodyBuf.copy(buf, 12);
  buf.writeUInt16LE(0, 12 + bodyBuf.length);
  return buf;
}

interface Packet {
  id: number;
  type: number;
  body: string;
}

function drainPackets(buffer: Buffer): { packets: Packet[]; rest: Buffer } {
  const packets: Packet[] = [];
  let offset = 0;
  while (buffer.length - offset >= 4) {
    const length = buffer.readInt32LE(offset);
    if (length < 10) {
      throw new RconError(`invalid RCON packet length: ${length}`);
    }
    if (buffer.length - offset < 4 + length) break;
    const id = buffer.readInt32LE(offset + 4);
    const type = buffer.readInt32LE(offset + 8);
    const body = buffer.toString("utf8", offset + 12, offset + 4 + length - 2);
    packets.push({ id, type, body });
    offset += 4 + length;
  }
  return { packets, rest: offset === 0 ? buffer : buffer.subarray(offset) };
}

export function stripFormatting(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;]*m/g, "").replace(/§./g, "");
}

export function sendRconCommand(options: RconOptions, command: string): Promise<string> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  return new Promise<string>((resolve, reject) => {
    const socket = createConnection({ host: options.host, port: options.port });
    let pending: Buffer = Buffer.alloc(0);
    let authed = false;
    let settled = false;
    const chunks: string[] = [];

    const finish = (err: Error | undefined, result?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err !== undefined) reject(err);
      else resolve(result ?? "");
    };

    const timer = setTimeout(() => {
      finish(new RconError(`RCON timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    socket.on("connect", () => {
      socket.write(encodePacket(AUTH_REQUEST_ID, PACKET_TYPE_AUTH, options.password));
    });

    socket.on("data", (chunk: Buffer) => {
      try {
        pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
        const { packets, rest } = drainPackets(pending);
        pending = rest;
        for (const packet of packets) {
          if (!authed) {
            if (packet.id === -1) {
              finish(new RconError("RCON authentication failed"));
              return;
            }
            if (packet.id === AUTH_REQUEST_ID) {
              authed = true;
              socket.write(encodePacket(CMD_REQUEST_ID, PACKET_TYPE_COMMAND, command));
              socket.write(encodePacket(SENTINEL_REQUEST_ID, PACKET_TYPE_COMMAND, ""));
            }
            continue;
          }
          if (packet.type === PACKET_TYPE_RESPONSE && packet.id === CMD_REQUEST_ID) {
            chunks.push(packet.body);
          } else if (packet.id === SENTINEL_REQUEST_ID) {
            finish(undefined, stripFormatting(chunks.join("")));
            return;
          }
        }
      } catch (error) {
        finish(error instanceof Error ? error : new RconError(String(error)));
      }
    });

    socket.on("error", (error) => {
      finish(new RconError(`RCON connection error: ${error.message}`));
    });

    socket.on("close", () => {
      if (!settled) {
        if (authed && chunks.length > 0) {
          finish(undefined, stripFormatting(chunks.join("")));
        } else {
          finish(new RconError("RCON connection closed unexpectedly"));
        }
      }
    });
  });
}
