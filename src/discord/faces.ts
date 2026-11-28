import type { Client } from "discord.js";
import type { Logger } from "../log.ts";
import type { Player } from "../mc/server.ts";
import { renderFace } from "../skins/face.ts";
import { downloadSkin, lookupSkinUrl, textureHash, type Fetch } from "../skins/textures.ts";
import type { Store } from "../store.ts";

const RECHECK_MS = 6 * 60 * 60_000;
const FALLBACK = ":bust_in_silhouette:";

export function emojiName(hash: string): string {
  return `s_${hash.slice(0, 30)}`;
}

export class Faces {
  readonly #client: Client<true>;
  readonly #store: Store;
  readonly #fetch: Fetch;
  readonly #log: Logger;
  readonly #inFlight = new Map<string, Promise<boolean>>();

  constructor(client: Client<true>, store: Store, fetch: Fetch, log: Logger) {
    this.#client = client;
    this.#store = store;
    this.#fetch = fetch;
    this.#log = log;
  }

  async prune(): Promise<void> {
    const existing = await this.#client.application.emojis.fetch();
    for (const record of this.#store.listEmojis()) {
      if (!existing.has(record.id)) this.#store.deleteEmoji(record.hash);
    }
  }

  emoji(player: Player): string {
    const hash = this.#store.getSkin(player.id)?.hash;
    const record = hash === undefined ? undefined : this.#store.getEmoji(hash);
    return record === undefined ? FALLBACK : `<:${record.name}:${record.id}>`;
  }

  refresh(player: Player, force = false): Promise<boolean> {
    const running = this.#inFlight.get(player.id);
    if (running !== undefined) return running;
    const task = this.#refresh(player, force)
      .catch((error: unknown) => {
        this.#log.warn(`could not update the face of ${player.name}: ${String(error)}`);
        return false;
      })
      .finally(() => this.#inFlight.delete(player.id));
    this.#inFlight.set(player.id, task);
    return task;
  }

  async #refresh(player: Player, force: boolean): Promise<boolean> {
    const known = this.#store.getSkin(player.id);
    const fresh = known !== undefined && Date.now() - known.checkedAt < RECHECK_MS;
    const hasEmoji = known?.hash === undefined || this.#store.getEmoji(known.hash) !== undefined;
    if (!force && fresh && hasEmoji) return false;

    const url = await lookupSkinUrl(this.#fetch, player.id);
    const hash = url === undefined ? undefined : textureHash(url);
    if (url !== undefined && hash !== undefined && this.#store.getEmoji(hash) === undefined) {
      const face = renderFace(await downloadSkin(this.#fetch, url));
      const name = emojiName(hash);
      const emoji = await this.#client.application.emojis.create({ attachment: face, name });
      this.#store.putEmoji(hash, { id: emoji.id, name });
      this.#log.info(`uploaded face emoji ${name} for ${player.name}`);
    }

    const previous = known?.hash;
    this.#store.setSkin(player.id, hash, Date.now());
    if (previous !== undefined && previous !== hash) await this.#release(previous);
    return previous !== hash || !hasEmoji;
  }

  async #release(hash: string): Promise<void> {
    if (this.#store.skinInUse(hash)) return;
    const record = this.#store.getEmoji(hash);
    if (record === undefined) return;
    this.#store.deleteEmoji(hash);
    try {
      await this.#client.application.emojis.delete(record.id);
    } catch (error) {
      this.#log.warn(`could not delete unused emoji ${record.name}: ${String(error)}`);
    }
  }
}
