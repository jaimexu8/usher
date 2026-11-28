export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const TEXTURE_PREFIX = "https://textures.minecraft.net/texture/";
const FLOODGATE_PREFIX = "00000000-0000-0000-";

export function floodgateXuid(uuid: string): bigint | undefined {
  if (!uuid.startsWith(FLOODGATE_PREFIX)) return undefined;
  const hex = uuid.slice(FLOODGATE_PREFIX.length).replace("-", "");
  if (!/^[0-9a-f]{16}$/i.test(hex)) return undefined;
  const xuid = BigInt(`0x${hex}`);
  return xuid === 0n ? undefined : xuid;
}

export function textureHash(url: string): string | undefined {
  const match = /\/texture\/([0-9a-f]{16,})$/i.exec(url);
  return match?.[1]?.toLowerCase();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function getJson(fetch: Fetch, url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (response.status === 204 || response.status === 404) return undefined;
  if (!response.ok) throw new Error(`GET ${url} failed: HTTP ${response.status}`);
  return response.json();
}

export function parseMojangProfile(profile: unknown): string | undefined {
  if (!isRecord(profile) || !Array.isArray(profile.properties)) return undefined;
  const property: unknown = profile.properties.find(
    (entry: unknown) => isRecord(entry) && entry.name === "textures",
  );
  if (!isRecord(property) || typeof property.value !== "string") return undefined;
  const decoded: unknown = JSON.parse(Buffer.from(property.value, "base64").toString("utf8"));
  if (!isRecord(decoded) || !isRecord(decoded.textures)) return undefined;
  const skin = decoded.textures.SKIN;
  if (!isRecord(skin) || typeof skin.url !== "string") return undefined;
  const hash = textureHash(skin.url);
  return hash === undefined ? undefined : TEXTURE_PREFIX + hash;
}

export function parseGeyserSkin(body: unknown): string | undefined {
  if (!isRecord(body) || typeof body.texture_id !== "string") return undefined;
  return /^[0-9a-f]{16,}$/i.test(body.texture_id)
    ? TEXTURE_PREFIX + body.texture_id.toLowerCase()
    : undefined;
}

export async function lookupSkinUrl(fetch: Fetch, uuid: string): Promise<string | undefined> {
  const xuid = floodgateXuid(uuid);
  if (xuid !== undefined) {
    return parseGeyserSkin(await getJson(fetch, `https://api.geysermc.org/v2/skin/${xuid}`));
  }
  const id = uuid.replaceAll("-", "");
  return parseMojangProfile(
    await getJson(fetch, `https://sessionserver.mojang.com/session/minecraft/profile/${id}`),
  );
}

export async function downloadSkin(fetch: Fetch, url: string): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`GET ${url} failed: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}
