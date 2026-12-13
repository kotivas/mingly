// Cosmetics: the catalogue with what a player owns and wears, buying and wearing.
//
// A free item is granted at once. A paid one is bought with Telegram Stars: `buy` makes an invoice
// link, the client opens it, Telegram asks the bot to confirm (`checkout`) and, once the player has
// paid, reports the payment (`completePayment`), which is the only place that grants a paid item.

import type { Pool } from 'pg';
import { withTx } from '../db/pool.js';
import { CATALOG, findItem, type Item, type Slot } from './catalog.js';
import {
  equippedIds,
  findPayment,
  grant,
  markRefunded,
  ownedIds,
  paymentsByUsername,
  recordPayment,
  revoke,
  setEquipped,
  type PaymentRow,
} from './repo.js';

export type CosmeticsErrorCode = 'unknown_item' | 'not_owned' | 'payments_unavailable' | 'unknown_payment' | 'already_refunded';

const HTTP_STATUS: Record<CosmeticsErrorCode, number> = {
  unknown_item: 404,
  not_owned: 409,
  payments_unavailable: 503,
  unknown_payment: 404,
  already_refunded: 409,
};

export type Lang = 'ru' | 'en';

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

/** The shop after a purchase request; `invoice` is a link to pay when the item is not free. */
export interface BuyResult extends CosmeticsView {
  invoice: string | null;
}

const DESCRIPTION: Record<Lang, string> = { ru: 'Оформление карточки игрока', en: 'Player card nameplate' };

const PAYLOAD_PREFIX = 'cos1';
const CURRENCY = 'XTR';

const payloadOf = (telegramId: number, itemId: string): string => `${PAYLOAD_PREFIX}:${telegramId}:${itemId}`;

function parsePayload(payload: string): { telegramId: number; itemId: string } | null {
  const m = /^cos1:(\d+):([a-z0-9_-]{1,40})$/.exec(payload);
  return m ? { telegramId: Number(m[1]), itemId: m[2]! } : null;
}

/** What an invoice for one item says. `stars` is the whole price: Stars have no minor units. */
export interface InvoiceRequest {
  title: string;
  description: string;
  payload: string;
  stars: number;
}

/** The parts of Telegram's pre_checkout_query and successful_payment that the shop looks at. */
export interface PaymentInfo {
  invoice_payload: string;
  currency: string;
  total_amount: number;
}

export interface CosmeticsDeps {
  pool: Pool;
  /** Makes an invoice link in Stars; without it paid items cannot be bought. */
  createInvoice?: (request: InvoiceRequest) => Promise<string>;
  /** Returns the Stars of a payment to the buyer (Telegram refundStarPayment); without it nothing can be refunded. */
  refundStars?: (telegramId: number, chargeId: string) => Promise<void>;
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

  /**
   * Starts buying an item. A free item is granted now; for a paid one the answer carries the invoice
   * to pay. Buying an item the player already owns changes nothing.
   */
  async buy(telegramId: number, itemId: string, lang: Lang = 'en'): Promise<BuyResult> {
    const item = findItem(itemId);
    if (!item) throw new CosmeticsError('unknown_item');
    let invoice: string | null = null;
    if (!(await ownedIds(this.deps.pool, telegramId)).includes(item.id)) {
      if (item.price === 0) await grant(this.deps.pool, telegramId, item.id, 0);
      else {
        if (!this.deps.createInvoice) throw new CosmeticsError('payments_unavailable');
        invoice = await this.deps.createInvoice({
          title: item.name[lang] ?? item.name.en ?? item.id,
          description: DESCRIPTION[lang],
          payload: payloadOf(telegramId, item.id),
          stars: item.price,
        });
      }
    }
    return { ...(await this.view(telegramId)), invoice };
  }

  /**
   * Telegram asks whether a payment may go ahead (pre_checkout_query). Returns null to allow it, or the
   * text Telegram shows the player when it is refused: a wrong price or payer, an item already owned.
   */
  async checkout(fromId: number, payment: PaymentInfo): Promise<string | null> {
    const order = this.order(fromId, payment);
    if (!order) return 'This purchase is not available.';
    if ((await ownedIds(this.deps.pool, fromId)).includes(order.id)) return 'You already own this item.';
    return null;
  }

  /** The player has paid: record the payment and grant the item. A payment Telegram repeats is ignored. */
  async completePayment(fromId: number, payment: PaymentInfo & { telegram_payment_charge_id: string }): Promise<void> {
    const order = this.order(fromId, payment);
    if (!order) throw new Error(`Payment ${payment.telegram_payment_charge_id} does not match any item`);
    await withTx(this.deps.pool, async (db) => {
      const isNew = await recordPayment(db, {
        chargeId: payment.telegram_payment_charge_id,
        telegramId: fromId,
        itemId: order.id,
        stars: payment.total_amount,
      });
      if (isNew) await grant(db, fromId, order.id, payment.total_amount);
    });
  }

  /** Payments of a user by Telegram username, newest first. */
  payments(username: string): Promise<PaymentRow[]> {
    return paymentsByUsername(this.deps.pool, username);
  }

  /**
   * Refunds a payment by its charge id: Telegram returns the Stars first, then the item is taken away
   * from the buyer. The payment row is locked meanwhile, so two refunds of one payment cannot both go through.
   */
  async refund(chargeId: string): Promise<PaymentRow> {
    const refundStars = this.deps.refundStars;
    if (!refundStars) throw new CosmeticsError('payments_unavailable');
    return withTx(this.deps.pool, async (db) => {
      const payment = await findPayment(db, chargeId, true);
      if (!payment) throw new CosmeticsError('unknown_payment');
      if (payment.refundedAt) throw new CosmeticsError('already_refunded');
      await refundStars(payment.telegramId, payment.chargeId);
      await markRefunded(db, payment.chargeId);
      await revoke(db, payment.telegramId, payment.itemId);
      this.deps.onNameplateChange?.(payment.telegramId, null);
      return { ...payment, refundedAt: new Date() };
    });
  }

  /** The item a payment is for, when it was made by its own buyer, in Stars, at the listed price. */
  private order(fromId: number, payment: PaymentInfo): Item | null {
    const parsed = parsePayload(payment.invoice_payload);
    if (!parsed || parsed.telegramId !== fromId) return null;
    const item = findItem(parsed.itemId);
    if (!item || item.price === 0 || payment.currency !== CURRENCY || payment.total_amount !== item.price) return null;
    return item;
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
