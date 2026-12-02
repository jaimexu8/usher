import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, describe, it } from "node:test";
import { startAlertHttp } from "../src/alert-http.ts";
import { silentLogger } from "../src/log.ts";

describe("alert-http", () => {
  const posts: string[] = [];
  let base = "";
  const serverPromise = startAlertHttp({
    host: "127.0.0.1",
    port: 0,
    token: "test-token-123456",
    post: (content) => {
      posts.push(content);
      return Promise.resolve();
    },
    log: silentLogger,
  }).then((server) => {
    const { port } = server.address() as AddressInfo;
    base = `http://127.0.0.1:${String(port)}`;
    return server;
  });

  after(async () => {
    const server = await serverPromise;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error !== undefined) reject(error);
        else resolve();
      });
    });
  });

  async function ready(): Promise<void> {
    await serverPromise;
  }

  it("rejects missing or wrong bearer tokens", async () => {
    await ready();
    const missing = await fetch(`${base}/alert`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "x" }),
    });
    assert.equal(missing.status, 401);
    const wrong = await fetch(`${base}/alert`, {
      method: "POST",
      headers: {
        authorization: "Bearer wrong-token-xxxxxx",
        "content-type": "application/json",
      },
      body: JSON.stringify({ content: "x" }),
    });
    assert.equal(wrong.status, 401);
  });

  it("posts authorized content and serves health", async () => {
    await ready();
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    const res = await fetch(`${base}/alert`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token-123456",
        "content-type": "application/json",
      },
      body: JSON.stringify({ content: "**trapaholics backup:** test\nok" }),
    });
    assert.equal(res.status, 204);
    assert.deepEqual(posts, ["**trapaholics backup:** test\nok"]);
  });

  it("rejects empty content", async () => {
    await ready();
    const res = await fetch(`${base}/alert`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token-123456",
        "content-type": "application/json",
      },
      body: JSON.stringify({ content: "   " }),
    });
    assert.equal(res.status, 400);
  });
});
