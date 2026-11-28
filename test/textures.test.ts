import assert from "node:assert/strict";
import { test } from "node:test";
import {
  floodgateXuid,
  lookupSkinUrl,
  parseGeyserSkin,
  parseMojangProfile,
  textureHash,
  type Fetch,
} from "../src/skins/textures.ts";

const HASH = "292009a4925b58f02c77dadc3ecef07ea4c7472f64e0fdc32ce5522489362680";

function mojangProfile(skinUrl: string | undefined) {
  const textures = skinUrl === undefined ? {} : { SKIN: { url: skinUrl } };
  const value = Buffer.from(JSON.stringify({ textures })).toString("base64");
  return { id: "x", name: "x", properties: [{ name: "textures", value }] };
}

test("reads the skin from a Mojang profile and upgrades it to https", () => {
  assert.equal(
    parseMojangProfile(mojangProfile(`http://textures.minecraft.net/texture/${HASH}`)),
    `https://textures.minecraft.net/texture/${HASH}`,
  );
  assert.equal(parseMojangProfile(mojangProfile(undefined)), undefined);
  assert.equal(parseMojangProfile({}), undefined);
});

test("reads the skin from a GeyserMC response", () => {
  assert.equal(
    parseGeyserSkin({ texture_id: HASH }),
    `https://textures.minecraft.net/texture/${HASH}`,
  );
  assert.equal(parseGeyserSkin({}), undefined);
  assert.equal(parseGeyserSkin({ texture_id: "../evil" }), undefined);
});

test("detects Floodgate UUIDs", () => {
  assert.equal(floodgateXuid("00000000-0000-0000-0009-01f70eb41036"), 2535435405627446n);
  assert.equal(floodgateXuid("069a79f4-44e9-4726-a5be-fca90e38aaf5"), undefined);
  assert.equal(floodgateXuid("00000000-0000-0000-0000-000000000000"), undefined);
});

test("extracts texture hashes", () => {
  assert.equal(textureHash(`https://textures.minecraft.net/texture/${HASH}`), HASH);
  assert.equal(textureHash("https://example.com/skin.png"), undefined);
});

test("asks GeyserMC for Bedrock players and Mojang for Java players", async () => {
  const urls: string[] = [];
  const fetch: Fetch = (url) => {
    urls.push(url);
    return Promise.resolve(new Response(null, { status: 204 }));
  };
  await lookupSkinUrl(fetch, "00000000-0000-0000-0009-01f70eb41036");
  await lookupSkinUrl(fetch, "069a79f4-44e9-4726-a5be-fca90e38aaf5");
  assert.deepEqual(urls, [
    "https://api.geysermc.org/v2/skin/2535435405627446",
    "https://sessionserver.mojang.com/session/minecraft/profile/069a79f444e94726a5befca90e38aaf5",
  ]);
});
