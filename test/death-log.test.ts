import assert from "node:assert/strict";
import { appendFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { silentLogger } from "../src/log.ts";
import { LogTailer, parseDeathLine } from "../src/mc/death-log.ts";

const line = (message: string) => `[16:48:10] [Server thread/INFO]: System chat: ${message}`;

test("parses vanilla death messages", () => {
  assert.deepEqual(parseDeathLine(line("BrapChimp was shot by Skeleton")), {
    name: "BrapChimp",
    cause: "was shot by Skeleton",
  });
  assert.deepEqual(parseDeathLine(`${line(".Bedrock_Guy drowned")}\r`), {
    name: ".Bedrock_Guy",
    cause: "drowned",
  });
  assert.deepEqual(parseDeathLine(line("Alex died")), { name: "Alex", cause: "died" });
  assert.deepEqual(parseDeathLine(line("Alex fell from a high place")), {
    name: "Alex",
    cause: "fell from a high place",
  });
  assert.deepEqual(parseDeathLine("[01:02:03] [Server thread/INFO]: Alex tried to swim in lava"), {
    name: "Alex",
    cause: "tried to swim in lava",
  });
});

test("ignores non-death lines", () => {
  for (const text of [
    line("Alex joined the game"),
    line("Alex left the game"),
    line("Alex has made the advancement [Stone Age]"),
    line("Alex has completed the challenge [Return to Sender]"),
    line("[haime: Made Alex a server operator]"),
    line("[Rcon: Saved the game]"),
    "[16:48:10] [Server thread/INFO]: BrapChimp was kicked due to keepalive timeout!",
    "[16:48:10] [Server thread/INFO]: <Alex> I was slain lol",
    "[16:48:10] [Async Chat Thread - #3/INFO]: Alex was shot by Skeleton",
    "",
  ]) {
    assert.equal(parseDeathLine(text), undefined, text);
  }
});

test("tails appended lines, skips existing content, and follows rotation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "usher-log-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "latest.log");
  await writeFile(path, "old line\n");

  const lines: string[] = [];
  const tailer = new LogTailer({ path, onLine: (l) => lines.push(l), log: silentLogger });
  await tailer.start();
  tailer.stop();

  await appendFile(path, "first\nsec");
  await tailer.poll();
  assert.deepEqual(lines, ["first"]);

  await appendFile(path, "ond é\n");
  await tailer.poll();
  assert.deepEqual(lines, ["first", "second é"]);

  await rename(path, join(dir, "old.log"));
  await tailer.poll();
  await writeFile(path, "fresh\n");
  await tailer.poll();
  assert.deepEqual(lines, ["first", "second é", "fresh"]);

  await writeFile(path, "x\n");
  await tailer.poll();
  assert.deepEqual(lines, ["first", "second é", "fresh", "x"]);
});
