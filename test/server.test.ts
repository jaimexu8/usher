import assert from "node:assert/strict";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { silentLogger } from "../src/log.ts";
import { RpcClient, RpcError } from "../src/mc/rpc.ts";
import { MinecraftServer, STOPPING, type Player, type ServerSnapshot } from "../src/mc/server.ts";

const SECRET = "a".repeat(40);
const alex: Player = { id: "a", name: "Alex" };
const steve: Player = { id: "s", name: "Steve" };

type Handler = (method: string, params: unknown) => unknown;

async function fakeServer(t: TestContext, handler: Handler) {
  const wss = new WebSocketServer({
    port: 0,
    verifyClient: ({ req }: { req: IncomingMessage }) =>
      req.headers.authorization === `Bearer ${SECRET}`,
  });
  await once(wss, "listening");
  const sockets: WebSocket[] = [];
  wss.on("connection", (socket) => {
    sockets.push(socket);
    socket.on("message", (raw: RawData) => {
      const message = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : "{}") as {
        id: number;
        method: string;
        params?: unknown;
      };
      let reply: object;
      try {
        reply = { result: handler(message.method, message.params) };
      } catch (error) {
        reply = { error: { code: -32601, message: String(error) } };
      }
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...reply }));
    });
  });
  t.after(() => {
    wss.clients.forEach((client) => {
      client.terminate();
    });
    wss.close();
  });
  const notify = (method: string, ...params: unknown[]) => {
    for (const socket of sockets) {
      socket.send(
        JSON.stringify({ jsonrpc: "2.0", method: `minecraft:notification/${method}`, params }),
      );
    }
  };
  return { url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`, notify, sockets };
}

function client(t: TestContext, url: string, secret = SECRET) {
  const rpc = new RpcClient({ url, secret, log: silentLogger, minBackoffMs: 20, maxBackoffMs: 50 });
  const server = new MinecraftServer(rpc, silentLogger);
  t.after(() => {
    rpc.stop();
  });
  return { rpc, server };
}

const status = (players: Player[]) => (method: string) => {
  if (method === "minecraft:server/status") {
    return { started: true, version: { name: "26.3", protocol: 777 }, players };
  }
  if (method === "minecraft:serversettings/max_players") return 20;
  throw new Error(`unexpected ${method}`);
};

test("syncs the player list on connect and follows joins and leaves", async (t) => {
  const fake = await fakeServer(t, status([steve]));
  const { rpc, server } = client(t, fake.url);
  rpc.start();
  const [snapshot] = (await once(server, "sync")) as [ServerSnapshot];
  assert.deepEqual(snapshot, { online: true, version: "26.3", maxPlayers: 20, players: [steve] });

  const joined = once(server, "joined");
  fake.notify("players/joined", alex);
  assert.deepEqual(await joined, [alex]);
  assert.deepEqual(server.snapshot.players, [alex, steve]);

  const left = once(server, "left");
  fake.notify("players/left", steve);
  assert.deepEqual(await left, [steve]);
  assert.deepEqual(server.snapshot.players, [alex]);
});

test("ignores duplicate joins and leaves of unknown players", async (t) => {
  const fake = await fakeServer(t, status([alex]));
  const { rpc, server } = client(t, fake.url);
  const events: string[] = [];
  server.on("joined", (p) => events.push(`join ${p.name}`));
  server.on("left", (p) => events.push(`left ${p.name}`));
  rpc.start();
  await once(server, "sync");
  fake.notify("players/joined", alex);
  fake.notify("players/left", steve);
  fake.notify("players/joined", steve);
  await once(server, "joined");
  assert.deepEqual(events, ["join Steve"]);
});

test("goes offline when the connection drops and reconnects", async (t) => {
  const fake = await fakeServer(t, status([alex]));
  const { rpc, server } = client(t, fake.url);
  rpc.start();
  await once(server, "sync");
  const offline = once(server, "offline");
  fake.sockets[0]?.terminate();
  await offline;
  assert.equal(server.snapshot.online, false);
  assert.deepEqual(server.snapshot.players, []);
  const [snapshot] = (await once(server, "sync")) as [ServerSnapshot];
  assert.equal(snapshot.online, true);
});

test("marks the server offline when it announces it is stopping", async (t) => {
  const fake = await fakeServer(t, status([alex]));
  const { rpc, server } = client(t, fake.url);
  rpc.start();
  await once(server, "sync");
  const offline = once(server, "offline");
  fake.notify("server/stopping");
  await offline;
  assert.equal(server.snapshot.online, false);
});

test("never connects with a wrong secret", async (t) => {
  const fake = await fakeServer(t, status([]));
  const { rpc, server } = client(t, fake.url, "b".repeat(40));
  let synced = false;
  server.on("sync", () => (synced = true));
  rpc.start();
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(synced, false);
  assert.equal(rpc.connected, false);
});

test("passes admin calls through with named params and surfaces RPC errors", async (t) => {
  const calls: [string, unknown][] = [];
  const fake = await fakeServer(t, (method, params) => {
    calls.push([method, params]);
    if (method === "minecraft:players/kick") return [{ name: "Alex" }];
    if (method === "minecraft:server/system_message") return true;
    if (method === "minecraft:bans") return [];
    return status([alex])(method);
  });
  const { rpc, server } = client(t, fake.url);
  rpc.start();
  await once(server, "sync");

  assert.equal(await server.kick("Alex", "bye"), "Alex");
  await server.say("hello");
  assert.equal(await server.pardon("Nobody"), false);
  assert.deepEqual(calls.slice(-3), [
    [
      "minecraft:players/kick",
      { kick: [{ player: { name: "Alex" }, message: { literal: "bye" } }] },
    ],
    [
      "minecraft:server/system_message",
      { message: { message: { literal: "hello" }, overlay: false } },
    ],
    ["minecraft:bans", undefined],
  ]);
  await assert.rejects(rpc.call("nope"), RpcError);
});

test("reports offline once when a stop is followed by the connection closing", async (t) => {
  const fake = await fakeServer(t, status([alex]));
  const { rpc, server } = client(t, fake.url);
  const reasons: string[] = [];
  server.on("offline", (reason) => reasons.push(reason));
  rpc.start();
  await once(server, "sync");
  fake.notify("server/stopping");
  await once(server, "offline");
  fake.sockets[0]?.terminate();
  await once(server, "sync");
  assert.deepEqual(reasons, [STOPPING]);
});

test("reports offline once when the server is unreachable from the start", async (t) => {
  const { rpc, server } = client(t, "ws://127.0.0.1:1");
  let count = 0;
  server.on("offline", () => count++);
  rpc.start();
  await once(server, "offline");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(count, 1);
  assert.equal(server.snapshot.online, false);
});

test("announces the server as started when it comes back after an outage", async (t) => {
  const fake = await fakeServer(t, status([]));
  const { rpc, server } = client(t, fake.url);
  let started = 0;
  server.on("started", () => started++);
  rpc.start();
  await once(server, "sync");
  assert.equal(started, 0);
  fake.sockets[0]?.terminate();
  await once(server, "offline");
  await once(server, "started");
  assert.equal(started, 1);
});
