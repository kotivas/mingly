// Cosmetics: the catalogue with what a player owns and wears, buying and wearing. Buying is only a
// confirmation for now: nothing is charged, the item is granted at its listed price.

import type { Pool } from 'pg';
import { CATALOG, findItem, type Item, type Slot } from './catalog.js';
import { equippedIds, grant, ownedIds, setEquipped } from './repo.js';

export type CosmeticsErrorCode = 'unknown_item' | 'not_owned';

const HTTP_STATUS: Record<CosmeticsErrorCode, number> = { unknown_item: 404, not_owned: 409 };

export class CosmeticsError extends Error {
  readonly status: number;
  constructor(readonly code: CosmeticsErrorCode) {
    super(code);
    this.name = 'CosmeticsError';
    this.status = HTTP_STATUS[code];
  }
}

export interface ShopItem extends Item {
  owned: boolean;
  equipped: boolean;
}

export interface CosmeticsView {
  items: ShopItem[];
}

export interface CosmeticsDeps {
  pool: Pool;
  /** Told when a player puts a nameplate on or takes it off, so open lobbies can show it at once. */
  onNameplateChange?: (userId: number, file: string | null) => void;
}

/** The picture of the nameplate a player wears, or null. */
export async function equippedNameplateFile(pool: Pool, telegramId: number): Promise<string | null> {
  const id = (await equippedIds(pool, telegramId)).nameplate;
  return (id ? findItem(id)?.file : null) ?? null;
}

export class CosmeticsService {
  constructor(private readonly deps: CosmeticsDeps) {}

  async view(telegramId: number): Promise<CosmeticsView> {
    const [owned, worn] = await Promise.all([ownedIds(this.deps.pool, telegramId), equippedIds(this.deps.pool, telegramId)]);
    const have = new Set(owned);
    const wearing = new Set(Object.values(worn));
    return { items: CATALOG.map((item) => ({ ...item, owned: have.has(item.id), equipped: wearing.has(item.id) })) };
  }

  /** Buys an item; buying one that is already owned changes nothing. */
  async buy(telegramId: number, itemId: string): Promise<CosmeticsView> {
    const item = findItem(itemId);
    if (!item) throw new CosmeticsError('unknown_item');
    await grant(this.deps.pool, telegramId, item.id, item.price);
    return this.view(telegramId);
  }

  /** Wears an owned item in its slot, or takes the slot's item off when `itemId` is null. */
  async equip(telegramId: number, slot: Slot, itemId: string | null): Promise<CosmeticsView> {
    if (itemId !== null) {
      const item = findItem(itemId);
      if (!item || item.slot !== slot) throw new CosmeticsError('unknown_item');
      if (!(await ownedIds(this.deps.pool, telegramId)).includes(item.id)) throw new CosmeticsError('not_owned');
    }
    await setEquipped(this.deps.pool, telegramId, slot, itemId);
    if (slot === 'nameplate' && this.deps.onNameplateChange) {
      const { rows } = await this.deps.pool.query('SELECT id FROM users WHERE telegram_id = $1', [telegramId]);
      const userId = rows[0]?.id as number | undefined;
      if (userId !== undefined) this.deps.onNameplateChange(Number(userId), itemId === null ? null : (findItem(itemId)?.file ?? null));
    }
    return this.view(telegramId);
  }
}
