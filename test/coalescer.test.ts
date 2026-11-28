import assert from "node:assert/strict";
import { test } from "node:test";
import { Coalescer, RetryAfter } from "../src/coalescer.ts";

test("applies only the latest value while busy", async () => {
  const applied: number[] = [];
  let release: () => void = () => undefined;
  const coalescer = new Coalescer<number>({
    onError: (error) => assert.fail(String(error)),
    apply: async (value) => {
      applied.push(value);
      if (value === 1) await new Promise<void>((resolve) => (release = resolve));
    },
  });
  coalescer.set(1);
  coalescer.set(2);
  coalescer.set(3);
  release();
  await coalescer.idle();
  assert.deepEqual(applied, [1, 3]);
});

test("skips values equal to the last applied one", async () => {
  const applied: string[] = [];
  const coalescer = new Coalescer<string>({
    onError: (error) => assert.fail(String(error)),
    apply: (value) => {
      applied.push(value);
      return Promise.resolve();
    },
  });
  coalescer.set("a");
  await coalescer.idle();
  coalescer.set("a");
  await coalescer.idle();
  assert.deepEqual(applied, ["a"]);
});

test("respects the rate limit and still applies the final value", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const applied: [number, number][] = [];
  const coalescer = new Coalescer<number>({
    limit: { count: 2, windowMs: 600_000 },
    onError: (error) => assert.fail(String(error)),
    apply: (value) => {
      applied.push([value, Date.now()]);
      return Promise.resolve();
    },
  });

  return (async () => {
    coalescer.set(1);
    await Promise.resolve();
    await coalescer.idle();
    coalescer.set(2);
    await coalescer.idle();
    coalescer.set(3);
    coalescer.set(4);
    await Promise.resolve();
    assert.deepEqual(
      applied.map(([value]) => value),
      [1, 2],
    );
    t.mock.timers.tick(599_999);
    await Promise.resolve();
    assert.equal(applied.length, 2);
    t.mock.timers.tick(1);
    await coalescer.idle();
    assert.deepEqual(applied.at(-1), [4, 600_000]);
    coalescer.dispose();
  })();
});

test("waits for RetryAfter before trying again", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let attempts = 0;
  const coalescer = new Coalescer<string>({
    onError: (error) => assert.fail(String(error)),
    apply: () => {
      attempts++;
      return attempts === 1 ? Promise.reject(new RetryAfter(5_000)) : Promise.resolve();
    },
  });
  return (async () => {
    coalescer.set("x");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(attempts, 1);
    t.mock.timers.tick(4_999);
    await Promise.resolve();
    assert.equal(attempts, 1);
    t.mock.timers.tick(1);
    await coalescer.idle();
    assert.equal(attempts, 2);
  })();
});

test("backs off after repeated errors and resets after a success", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const attempts: number[] = [];
  let failing = true;
  const coalescer = new Coalescer<string>({
    onError: () => undefined,
    apply: () => {
      attempts.push(Date.now());
      return failing ? Promise.reject(new Error("no access")) : Promise.resolve();
    },
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return (async () => {
    coalescer.set("x");
    await settle();
    t.mock.timers.tick(30_000);
    await settle();
    t.mock.timers.tick(60_000);
    await settle();
    assert.deepEqual(attempts, [0, 30_000, 90_000]);
    failing = false;
    t.mock.timers.tick(120_000);
    await coalescer.idle();
    assert.equal(attempts.at(-1), 210_000);
  })();
});
