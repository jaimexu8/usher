import { PNG } from "pngjs";

const FACE = { x: 8, y: 8 };
const HAT = { x: 40, y: 8 };
const FACE_SIZE = 8;

export function renderFace(skinPng: Buffer, scale = 16): Buffer {
  const skin = PNG.sync.read(skinPng);
  if (skin.width !== 64 || (skin.height !== 64 && skin.height !== 32)) {
    throw new Error(`unexpected skin size ${skin.width}x${skin.height}`);
  }
  const size = FACE_SIZE * scale;
  const out = new PNG({ width: size, height: size });
  const useHat = skin.height === 64 || !hatFullyOpaque(skin);

  for (let y = 0; y < FACE_SIZE; y++) {
    for (let x = 0; x < FACE_SIZE; x++) {
      const base = (FACE.y + y) * skin.width + FACE.x + x;
      const hat = (HAT.y + y) * skin.width + HAT.x + x;
      const pixel = useHat
        ? blend(skin.data, base * 4, hat * 4)
        : blend(skin.data, base * 4, base * 4);
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const target = ((y * scale + dy) * size + x * scale + dx) * 4;
          out.data[target] = pixel[0];
          out.data[target + 1] = pixel[1];
          out.data[target + 2] = pixel[2];
          out.data[target + 3] = 255;
        }
      }
    }
  }
  return PNG.sync.write(out);
}

function hatFullyOpaque(skin: PNG): boolean {
  for (let y = 0; y < FACE_SIZE; y++) {
    for (let x = 0; x < FACE_SIZE; x++) {
      if (skin.data[((HAT.y + y) * skin.width + HAT.x + x) * 4 + 3] !== 255) return false;
    }
  }
  return true;
}

function blend(data: Buffer, base: number, hat: number): [number, number, number] {
  const alpha = (data[hat + 3] ?? 0) / 255;
  const channel = (offset: number) =>
    Math.round((data[hat + offset] ?? 0) * alpha + (data[base + offset] ?? 0) * (1 - alpha));
  return [channel(0), channel(1), channel(2)];
}
