import type { Db } from '../db/pool.js';
import type { Slot } from './catalog.js';

export async function ownedIds(db: Db, telegramId: number): Promise<string[]> {
  const { rows } = await db.query('SELECT item_id FROM user_cosmetics WHERE telegram_id = $1', [telegramId]);
  return rows.map((r) => r.item_id as string);
}

export async function equippedIds(db: Db, telegramId: number): Promise<Partial<Record<Slot, string>>> {
  const { rows } = await db.query('SELECT slot, item_id FROM user_equipment WHERE telegram_id = $1', [telegramId]);
  const out: Partial<Record<Slot, string>> = {};
  for (const r of rows) out[r.slot as Slot] = r.item_id as string;
  return out;
}

/** Gives an item to the player; a second grant of the same item changes nothing. */
export async function grant(db: Db, telegramId: number, itemId: string, price: number): Promise<void> {
  await db.query(
    `INSERT INTO user_cosmetics (telegram_id, item_id, price) VALUES ($1, $2, $3)
     ON CONFLICT (telegram_id, item_id) DO NOTHING`,
    [telegramId, itemId, price],
  );
}

/** Wears an item in its slot, or takes the slot's item off with null. */
export async function setEquipped(db: Db, telegramId: number, slot: Slot, itemId: string | null): Promise<void> {
  if (itemId === null) {
    await db.query('DELETE FROM user_equipment WHERE telegram_id = $1 AND slot = $2', [telegramId, slot]);
    return;
  }
  await db.query(
    `INSERT INTO user_equipment (telegram_id, slot, item_id) VALUES ($1, $2, $3)
     ON CONFLICT (telegram_id, slot) DO UPDATE SET item_id = EXCLUDED.item_id`,
    [telegramId, slot, itemId],
  );
}

/** Records a Stars payment. False when this charge was already recorded (Telegram repeated the update). */
export async function recordPayment(db: Db, p: { chargeId: string; telegramId: number; itemId: string; stars: number }): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO cosmetic_payments (charge_id, telegram_id, item_id, stars) VALUES ($1, $2, $3, $4)
     ON CONFLICT (charge_id) DO NOTHING`,
    [p.chargeId, p.telegramId, p.itemId, p.stars],
  );
  return rowCount === 1;
}

export interface PaymentRow {
  chargeId: string;
  telegramId: number;
  username: string | null;
  itemId: string;
  stars: number;
  paidAt: Date;
  refundedAt: Date | null;
}

const PAYMENT_COLUMNS = `p.charge_id, p.telegram_id, u.username, p.item_id, p.stars, p.paid_at, p.refunded_at`;

function toPayment(r: Record<string, unknown>): PaymentRow {
  return {
    chargeId: r.charge_id as string,
    telegramId: Number(r.telegram_id),
    username: (r.username as string | null) ?? null,
    itemId: r.item_id as string,
    stars: r.stars as number,
    paidAt: r.paid_at as Date,
    refundedAt: (r.refunded_at as Date | null) ?? null,
  };
}

/** Payments of the user with this Telegram username (case-insensitive, with or without "@"), newest first. */
export async function paymentsByUsername(db: Db, username: string, limit = 20): Promise<PaymentRow[]> {
  const { rows } = await db.query(
    `SELECT ${PAYMENT_COLUMNS} FROM cosmetic_payments p JOIN users u ON u.telegram_id = p.telegram_id
     WHERE lower(u.username) = lower($1) ORDER BY p.paid_at DESC LIMIT $2`,
    [username.replace(/^@/, ''), limit],
  );
  return rows.map(toPayment);
}

/** One payment by its charge id, locked for the rest of the transaction when `lock` is set. */
export async function findPayment(db: Db, chargeId: string, lock = false): Promise<PaymentRow | null> {
  const { rows } = await db.query(
    `SELECT ${PAYMENT_COLUMNS} FROM cosmetic_payments p LEFT JOIN users u ON u.telegram_id = p.telegram_id
     WHERE p.charge_id = $1 ${lock ? 'FOR UPDATE OF p' : ''}`,
    [chargeId],
  );
  return rows[0] ? toPayment(rows[0]) : null;
}

export async function markRefunded(db: Db, chargeId: string): Promise<void> {
  await db.query('UPDATE cosmetic_payments SET refunded_at = now() WHERE charge_id = $1', [chargeId]);
}

/** Takes an item away from a player, also off the slot it is worn in. */
export async function revoke(db: Db, telegramId: number, itemId: string): Promise<void> {
  await db.query('DELETE FROM user_equipment WHERE telegram_id = $1 AND item_id = $2', [telegramId, itemId]);
  await db.query('DELETE FROM user_cosmetics WHERE telegram_id = $1 AND item_id = $2', [telegramId, itemId]);
}
