import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { bearerToken, readBody, tokenMatches } from "../http.ts";
import type { Logger } from "../log.ts";
import { soundFilePath, type Soundboard } from "./soundboard.ts";

const MAX_BODY_BYTES = 4_096;

export interface VoiceControlOptions {
  readonly host: string;
  readonly port: number;
  readonly token: string;
  readonly soundsDir: string;
  readonly soundboard: Pick<Soundboard, "playNow" | "stopPlayback" | "reschedule">;
  readonly log: Logger;
}

function reply(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function playRequest(
  req: IncomingMessage,
  soundsDir: string,
): Promise<{ path: string; interrupt: boolean } | undefined> {
  let body: unknown;
  try {
    body = JSON.parse((await readBody(req, MAX_BODY_BYTES)).toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof body !== "object" || body === null) return undefined;
  const path =
    "path" in body && typeof body.path === "string"
      ? soundFilePath(soundsDir, body.path)
      : undefined;
  if (path === undefined) return undefined;
  const info = await stat(path).catch(() => undefined);
  if (info?.isFile() !== true) return undefined;
  return { path, interrupt: !("interrupt" in body) || body.interrupt !== false };
}

export async function startVoiceControl(options: VoiceControlOptions): Promise<Server> {
  const { soundboard, log } = options;
  const server = createServer((req, res) => {
    void (async () => {
      const token = bearerToken(req.headers.authorization);
      if (token === undefined || !tokenMatches(token, options.token)) {
        reply(res, 401, { error: "unauthorized" });
        return;
      }
      if (req.method !== "POST") {
        reply(res, 404, { error: "not found" });
        return;
      }
      switch (req.url) {
        case "/play": {
          const request = await playRequest(req, options.soundsDir);
          if (request === undefined) {
            reply(res, 404, { error: "sound not found" });
            return;
          }
          const result = soundboard.playNow(request.path, request.interrupt);
          if (result === "disconnected") {
            reply(res, 409, { error: "the bot is not connected to voice right now" });
          } else if (result === "busy") {
            reply(res, 409, { error: "another sound is playing in voice, try again when it ends" });
          } else {
            reply(res, 200, { ok: true });
          }
          return;
        }
        case "/stop":
          soundboard.stopPlayback();
          reply(res, 200, { ok: true });
          return;
        case "/reschedule":
          soundboard.reschedule();
          reply(res, 200, { ok: true });
          return;
        default:
          reply(res, 404, { error: "not found" });
      }
    })().catch((error: unknown) => {
      log.error("voice control request failed", error);
      if (!res.headersSent) reply(res, 500, { error: "internal error" });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  log.info(`listening on http://${options.host}:${String(options.port)}`);
  return server;
}
