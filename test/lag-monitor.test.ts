import assert from "node:assert/strict";
import { createServer, type AddressInfo } from "node:net";
import { describe, it } from "node:test";
import type { Logger } from "../src/log.ts";
import {
  findNewSparkUrl,
  formatLagAlert,
  LagMonitor,
  parseTps,
  parseWorldEntities,
} from "../src/mc/lag-monitor.ts";
import { sendRconCommand } from "../src/mc/rcon.ts";

const noopLog: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => noopLog,
};

describe("parseTps", () => {
  it("parses standard Paper TPS output and asterisk-capped values", () => {
    assert.deepEqual(parseTps("TPS from last 1m, 5m, 15m: 20.0, *20.0, 19.8"), {
      tps1m: 20.0,
      tps5m: 20.0,
      tps15m: 19.8,
    });
    assert.deepEqual(parseTps("TPS from last 1m, 5m, 15m: 12.45, 16.1, 18.2"), {
      tps1m: 12.45,
      tps5m: 16.1,
      tps15m: 18.2,
    });
  });

  it("returns undefined on unparseable output", () => {
    assert.equal(parseTps("Unknown command"), undefined);
  });
});

describe("parseWorldEntities", () => {
  it("extracts totals and top entity types", () => {
    const raw = [
      "Total Ticking: 4072, Total Non-Ticking: 12",
      "  4000 (0) : minecraft:snowball",
      "  72 (0) : minecraft:snow_golem",
      "  0 (12) : minecraft:sheep",
    ].join("\n");
    assert.deepEqual(parseWorldEntities("minecraft:overworld", raw, 2), {
      world: "overworld",
      ticking: 4072,
      nonTicking: 12,
      top: ["snowball (4000)", "snow_golem (72)"],
    });
  });

  it("returns undefined for empty worlds", () => {
    assert.equal(parseWorldEntities("minecraft:the_nether", "No entities found."), undefined);
  });
});

describe("findNewSparkUrl", () => {
  it("picks the newest unseen URL of the matching type", () => {
    const json = JSON.stringify([
      {
        time: 2000,
        type: "Health report",
        data: { type: "url", value: "https://spark.lucko.me/old" },
      },
      {
        time: 5000,
        type: "Health report",
        data: { type: "url", value: "https://spark.lucko.me/newhealth" },
      },
      {
        time: 5100,
        type: "Profiler",
        data: { type: "url", value: "https://spark.lucko.me/newprof" },
      },
    ]);
    const seen = new Set(["https://spark.lucko.me/old"]);
    assert.equal(
      findNewSparkUrl(json, "Health report", 3000, seen),
      "https://spark.lucko.me/newhealth",
    );
    assert.equal(findNewSparkUrl(json, "Profiler", 3000, seen), "https://spark.lucko.me/newprof");
  });
});

describe("LagMonitor", () => {
  it("alerts after 2 consecutive low-TPS checks, attaches spark URLs, and respects cooldown", async () => {
    let clock = 100_000;
    let currentTps = "TPS from last 1m, 5m, 15m: 14.2, 16.5, 18.0";
    const activityEntries: {
      time: number;
      type: string;
      data: { type: string; value: string };
    }[] = [
      {
        time: 50_000,
        type: "Health report",
        data: { type: "url", value: "https://spark.lucko.me/stale" },
      },
    ];
    const commands: string[] = [];
    const alerts: string[] = [];

    const monitor = new LagMonitor({
      execRcon: (cmd) => {
        commands.push(cmd);
        if (cmd === "tps") return Promise.resolve(currentTps);
        if (cmd === "spark health") {
          activityEntries.push({
            time: clock + 100,
            type: "Health report",
            data: { type: "url", value: "https://spark.lucko.me/health1" },
          });
          return Promise.resolve("");
        }
        if (cmd === "spark profiler stop") {
          activityEntries.push({
            time: clock + 200,
            type: "Profiler",
            data: { type: "url", value: "https://spark.lucko.me/prof1" },
          });
          return Promise.resolve("");
        }
        if (cmd === "paper entity list * minecraft:overworld") {
          return Promise.resolve(
            "Total Ticking: 4072, Total Non-Ticking: 0\n  4000 (0) : minecraft:snowball\n  72 (0) : minecraft:snow_golem",
          );
        }
        return Promise.resolve("No entities found.");
      },
      getPlayers: () => [{ id: "1", name: "XsisT_" }],
      isOnline: () => true,
      adminLog: (text) => alerts.push(text),
      log: noopLog,
      threshold: 15,
      pollIntervalMs: 30_000,
      cooldownMs: 900_000,
      readActivity: () => Promise.resolve(JSON.stringify(activityEntries)),
      waitMs: () => Promise.resolve(),
      now: () => clock,
    });

    // First low check does not alert yet
    assert.equal(await monitor.checkOnce(), false);
    assert.equal(alerts.length, 0);

    // Recovery resets streak
    currentTps = "TPS from last 1m, 5m, 15m: 19.5, 19.8, 20.0";
    assert.equal(await monitor.checkOnce(), false);

    // Two consecutive low checks trigger alert
    currentTps = "TPS from last 1m, 5m, 15m: 14.2, 16.5, 18.0";
    assert.equal(await monitor.checkOnce(), false);
    assert.equal(await monitor.checkOnce(), true);
    assert.equal(alerts.length, 1);

    const msg = alerts[0] ?? "";
    assert.match(msg, /Low TPS alert.*< 15/);
    assert.match(msg, /XsisT\\_/);
    assert.match(msg, /https:\/\/spark\.lucko\.me\/health1/);
    assert.match(msg, /https:\/\/spark\.lucko\.me\/prof1/);
    assert.match(msg, /snowball \(4000\)/);
    assert.ok(commands.includes("spark health"));
    assert.ok(commands.includes("spark profiler stop"));

    // Cooldown suppresses immediate repeat alerts
    clock += 60_000;
    assert.equal(await monitor.checkOnce(), false);
    assert.equal(await monitor.checkOnce(), false);
    assert.equal(alerts.length, 1);
  });
});

describe("formatLagAlert", () => {
  it("formats manual health reports without a threshold banner", () => {
    const text = formatLagAlert({
      tps: { tps1m: 20, tps5m: 20, tps15m: 20 },
      players: [],
      healthUrl: "https://spark.lucko.me/abc",
      profilerUrl: undefined,
      worlds: [],
    });
    assert.match(text, /Server health report/);
    assert.match(text, /\*\*Online \(0\):\*\* none/);
    assert.match(text, /https:\/\/spark\.lucko\.me\/abc/);
  });
});

describe("sendRconCommand", () => {
  it("authenticates and returns the command response over TCP", async () => {
    const encode = (id: number, type: number, body: string): Buffer => {
      const bodyBuf = Buffer.from(body, "utf8");
      const len = 4 + 4 + bodyBuf.length + 2;
      const buf = Buffer.alloc(4 + len);
      buf.writeInt32LE(len, 0);
      buf.writeInt32LE(id, 4);
      buf.writeInt32LE(type, 8);
      bodyBuf.copy(buf, 12);
      return buf;
    };

    const server = createServer((socket) => {
      let buf: Buffer = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 4) {
          const len = buf.readInt32LE(0);
          if (buf.length < 4 + len) break;
          const id = buf.readInt32LE(4);
          const type = buf.readInt32LE(8);
          const body = buf.toString("utf8", 12, 4 + len - 2);
          buf = buf.subarray(4 + len);
          if (type === 3) {
            socket.write(encode(body === "secret" ? id : -1, 2, ""));
          } else if (type === 2) {
            const reply = body === "tps" ? "§aTPS from last 1m, 5m, 15m: 20.0, 20.0, 20.0" : "";
            socket.write(encode(id, 0, reply));
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const out = await sendRconCommand(
        { host: "127.0.0.1", port, password: "secret", timeoutMs: 2_000 },
        "tps",
      );
      assert.equal(out, "TPS from last 1m, 5m, 15m: 20.0, 20.0, 20.0");

      await assert.rejects(
        () =>
          sendRconCommand({ host: "127.0.0.1", port, password: "wrong", timeoutMs: 2_000 }, "tps"),
        /authentication failed/,
      );
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });
});
