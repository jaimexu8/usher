import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, test, type TestContext } from "node:test";
import type { ChatInputCommandInteraction } from "discord.js";
import { Commands, type CommandDeps } from "../src/discord/commands.ts";
import { silentLogger } from "../src/log.ts";
import { PowerBusyError, ServerPower, type PowerAction } from "../src/mc/power.ts";

const OWNER = "276153117651894285";

async function fakeDocker(t: TestContext, respond: () => Promise<number> | number = () => 204) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method ?? ""} ${req.url ?? ""}`);
    void Promise.resolve(respond()).then((status) => {
      res.writeHead(status);
      res.end(status >= 400 ? "docker says no" : undefined);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  const power = new ServerPower(`http://127.0.0.1:${String(port)}/containers/minecraft`);
  return { power, requests };
}

async function runCommand(power: ServerPower | undefined, userId: string, action: PowerAction) {
  const replies: string[] = [];
  const adminLog: string[] = [];
  const interaction = {
    commandName: "mc",
    user: { id: userId, username: "someone" },
    options: { getSubcommand: () => action },
    deferred: false,
    replied: false,
    deferReply() {
      this.deferred = true;
      return Promise.resolve();
    },
    reply: ({ content }: { content: string }) => Promise.resolve(replies.push(content)),
    editReply: ({ content }: { content: string }) => Promise.resolve(replies.push(content)),
  };
  const deps = { power, adminLog: (text: string) => adminLog.push(text), log: silentLogger };
  await new Commands(deps as unknown as CommandDeps).run(
    interaction as unknown as ChatInputCommandInteraction,
  );
  return { replies, adminLog };
}

describe("ServerPower", () => {
  test("gives the server longer than its own 60s save window before Docker kills it", async (t) => {
    const { power, requests } = await fakeDocker(t);
    assert.equal(await power.run("start"), "done");
    assert.equal(await power.run("stop"), "done");
    assert.equal(await power.run("restart"), "done");
    assert.deepEqual(requests, [
      "POST /containers/minecraft/start",
      "POST /containers/minecraft/stop?t=90",
      "POST /containers/minecraft/restart?t=90",
    ]);
  });

  test("reports when the container is already in the requested state", async (t) => {
    const { power } = await fakeDocker(t, () => 304);
    assert.equal(await power.run("stop"), "unchanged");
  });

  test("rejects when Docker refuses, then accepts the next action", async (t) => {
    let status = 500;
    const { power } = await fakeDocker(t, () => status);
    await assert.rejects(power.run("start"), /Docker start failed with 500: docker says no/);
    status = 204;
    assert.equal(await power.run("start"), "done");
  });

  test("runs one action at a time", async (t) => {
    const gate = Promise.withResolvers<number>();
    const { power, requests } = await fakeDocker(t, () => gate.promise);
    const stopping = power.run("stop");
    await assert.rejects(power.run("start"), PowerBusyError);
    gate.resolve(204);
    assert.equal(await stopping, "done");
    assert.equal(requests.length, 1);
  });
});

describe("/mc start, stop, and restart", () => {
  for (const action of ["start", "stop", "restart"] as const) {
    test(`${action} is refused for anyone but the owner`, async (t) => {
      const { power, requests } = await fakeDocker(t);
      const { replies, adminLog } = await runCommand(power, "111111111111111111", action);
      assert.deepEqual(replies, ["You are not allowed to do that."]);
      assert.deepEqual(adminLog, []);
      assert.deepEqual(requests, []);
    });

    test(`${action} runs for the owner and is logged`, async (t) => {
      const { power, requests } = await fakeDocker(t);
      const { replies, adminLog } = await runCommand(power, OWNER, action);
      assert.equal(replies.length, 1);
      assert.deepEqual(adminLog, [`someone (${OWNER}) requested a server ${action}`]);
      assert.equal(requests.length, 1);
    });
  }

  test("tells the owner when another action is in progress", async (t) => {
    const gate = Promise.withResolvers<number>();
    const { power } = await fakeDocker(t, () => gate.promise);
    const stopping = power.run("stop");
    const { replies } = await runCommand(power, OWNER, "start");
    assert.deepEqual(replies, ["A server stop is already in progress."]);
    gate.resolve(204);
    await stopping;
  });

  test("says so when the container URL is not configured", async () => {
    const { replies } = await runCommand(undefined, OWNER, "stop");
    assert.deepEqual(replies, ["Server start and stop is not configured."]);
  });
});
