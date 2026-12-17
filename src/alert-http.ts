import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { bearerToken, readBody, tokenMatches } from "./http.ts";
import type { Logger } from "./log.ts";

const MAX_BODY_BYTES = 8_192;
const MAX_CONTENT_CHARS = 2_000;

export interface AlertHttpOptions {
  host: string;
  port: number;
  token: string;
  post: (content: string) => Promise<void>;
  log: Logger;
}

function sendJson(res: ServerResponse, status: number, body?: Record<string, string>): void {
  if (body === undefined) {
    res.writeHead(status);
    res.end();
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

export async function startAlertHttp(options: AlertHttpOptions): Promise<Server> {
  const server = createServer((req, res) => {
    void handle(req, res, options);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  options.log.info(`listening on http://${options.host}:${String(options.port)}`);
  return server;
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  options: AlertHttpOptions,
): Promise<void> {
  try {
    if (req.method === "GET" && req.url === "/health") {
      sendJson(res, 200, { ok: "true" });
      return;
    }
    if (req.method !== "POST" || req.url !== "/alert") {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    const token = bearerToken(req.headers.authorization);
    if (token === undefined || !tokenMatches(token, options.token)) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    const raw = await readBody(req, MAX_BODY_BYTES);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf8")) as unknown;
    } catch {
      sendJson(res, 400, { error: "invalid json" });
      return;
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("content" in parsed) ||
      typeof parsed.content !== "string"
    ) {
      sendJson(res, 400, { error: "content string required" });
      return;
    }
    const content = parsed.content.trim();
    if (content === "") {
      sendJson(res, 400, { error: "content must not be empty" });
      return;
    }
    if (content.length > MAX_CONTENT_CHARS) {
      sendJson(res, 400, { error: `content exceeds ${String(MAX_CONTENT_CHARS)} characters` });
      return;
    }
    await options.post(content);
    sendJson(res, 204);
  } catch (error: unknown) {
    options.log.error("alert request failed", error);
    if (!res.headersSent) sendJson(res, 502, { error: "delivery failed" });
  }
}
