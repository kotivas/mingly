// The cosmetics catalogue. Every kind of item has its own JSON file next to this one; adding an item
// is a new entry there plus its picture files in web/public/cosmetics/.

import nameplates from './nameplates.json' with { type: 'json' };

export type Slot = 'nameplate';

export interface Item {
  id: string;
  slot: Slot;
  /** Display name per language code; `ru` and `en` are required, the client falls back to `en`. */
  name: Record<string, string>;
  /** The picture worn by the player, a path on the site. */
  file: string;
  /** A smaller picture for the shop. */
  preview: string;
  /** Price in Telegram Stars; 0 is free. */
  price: number;
}

type Entry = Omit<Item, 'slot'>;

function validNames(name: unknown): boolean {
  if (typeof name !== 'object' || name === null) return false;
  const map = name as Record<string, unknown>;
  return ['ru', 'en'].every((k) => typeof map[k] === 'string' && map[k].length > 0);
}

function load(slot: Slot, entries: readonly Entry[]): Item[] {
  return entries.map((e) => {
    const ok =
      /^[a-z0-9_-]{1,40}$/.test(e.id) &&
      validNames(e.name) &&
      e.file.startsWith('/cosmetics/') &&
      e.preview.startsWith('/cosmetics/') &&
      Number.isInteger(e.price) &&
      e.price >= 0;
    if (!ok) throw new Error(`Invalid cosmetics entry: ${JSON.stringify(e)}`);
    return { ...e, slot };
  });
}

export const CATALOG: readonly Item[] = load('nameplate', nameplates);

if (new Set(CATALOG.map((i) => i.id)).size !== CATALOG.length) throw new Error('Duplicate cosmetics id');

export function findItem(id: string): Item | undefined {
  return CATALOG.find((i) => i.id === id);
}
