import assert from "node:assert/strict";
import { test } from "node:test";
import { PNG } from "pngjs";
import { renderFace } from "../src/skins/face.ts";

function skin(height: 64 | 32, paint: (x: number, y: number) => [number, number, number, number]) {
  const png = new PNG({ width: 64, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < 64; x++) {
      const [r, g, b, a] = paint(x, y);
      png.data.set([r, g, b, a], (y * 64 + x) * 4);
    }
  }
  return PNG.sync.write(png);
}

function pixel(png: PNG, x: number, y: number): number[] {
  const i = (y * png.width + x) * 4;
  return [...png.data.subarray(i, i + 4)];
}

const inFace = (x: number, y: number) => x >= 8 && x < 16 && y >= 8 && y < 16;
const inHat = (x: number, y: number) => x >= 40 && x < 48 && y >= 8 && y < 16;

test("crops the face, scales it up and draws the hat layer over it", () => {
  const input = skin(64, (x, y) => {
    if (inFace(x, y)) return [200, 0, 0, 255];
    if (inHat(x, y)) return x === 40 && y === 8 ? [0, 0, 255, 255] : [0, 0, 0, 0];
    return [0, 255, 0, 255];
  });
  const out = PNG.sync.read(renderFace(input, 4));
  assert.equal(out.width, 32);
  assert.equal(out.height, 32);
  assert.deepEqual(pixel(out, 0, 0), [0, 0, 255, 255]);
  assert.deepEqual(pixel(out, 3, 3), [0, 0, 255, 255]);
  assert.deepEqual(pixel(out, 4, 0), [200, 0, 0, 255]);
  assert.deepEqual(pixel(out, 31, 31), [200, 0, 0, 255]);
});

test("ignores a fully opaque hat on legacy 64x32 skins", () => {
  const input = skin(32, (x, y) => {
    if (inFace(x, y)) return [10, 20, 30, 255];
    if (inHat(x, y)) return [0, 0, 0, 255];
    return [0, 0, 0, 0];
  });
  const out = PNG.sync.read(renderFace(input, 1));
  assert.deepEqual(pixel(out, 5, 5), [10, 20, 30, 255]);
});

test("rejects images that are not skins", () => {
  const png = new PNG({ width: 16, height: 16 });
  assert.throws(() => renderFace(PNG.sync.write(png)), /unexpected skin size/);
});
