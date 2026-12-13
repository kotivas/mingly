import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthError, AuthService } from '../src/auth/service.js';
import { CATALOG, type Item } from '../src/cosmetics/catalog.js';
import { CosmeticsError, CosmeticsService, equippedNameplateFile } from '../src/cosmetics/service.js';
import { FakeMembers } from './helpers/fakes.js';
import { TEST_BOT_TOKEN, buildInitData } from './helpers/initData.js';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from './helpers/db.js';

const NOW = 1_700_000_000;
const OWNER = 42;
const PLATE = CATALOG[0]!;
// The shipped catalogue has only a free item, so the paid flow is tried on a test item added to it.
// It is a copy of a real item, so the test does not depend on which picture fields an item has.
const PAID: Item = { ...PLATE, id: 'test-paid', name: { ru: 'Платный', en: 'Paid' }, price: 50 };
const pay = (from: number, over: Partial<{ invoice_payload: string; currency: string; total_amount: number }> = {}) => ({
  invoice_payload: `cos1:${from}:${PAID.id}`,
  currency: 'XTR',
  total_amount: PAID.price,
  ...over,
});

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return err instanceof AuthError || err instanceof CosmeticsError ? err.code : `unexpected:${String(err)}`;
  }
  return 'no_error';
}

describe.skipIf(!TEST_DATABASE_URL)('cosmetics (postgres)', () => {
  let db: TestDb;
  let shop: CosmeticsService;
  let auth: AuthService;

  beforeAll(async () => {
    db = await createTestDb();
    (CATALOG as Item[]).push(PAID);
  });
  afterAll(async () => {
    (CATALOG as Item[]).pop();
    await db.drop();
  });
  beforeEach(async () => {
    await db.pool.query('TRUNCATE user_cosmetics, user_equipment, cosmetic_payments');
    shop = new CosmeticsService({ pool: db.pool, createInvoice: async (r) => `https://t.me/$invoice/${r.payload}` });
    auth = new AuthService({
      pool: db.pool,
      members: new FakeMembers(),
      botToken: TEST_BOT_TOKEN,
      sessionSecret: 's'.repeat(40),
      sessionTtlSec: 3600,
      initDataMaxAgeSec: 86_400,
      nowSec: () => NOW,
      ownerTelegramId: OWNER,
    });
  });

  const init = (id: number) => buildInitData({ authDate: NOW, user: { id, first_name: 'T' } });

  it('only the owner gets into the shop', async () => {
    expect(auth.requireUser(init(7))).toBe(7);
    expect(auth.requireOwner(init(OWNER))).toBe(OWNER);
    expect(() => auth.requireOwner(init(7))).toThrow(AuthError);
  });

  it('buying is idempotent and records the price', async () => {
    await shop.buy(OWNER, PLATE.id);
    const view = await shop.buy(OWNER, PLATE.id);
    expect(view.items.find((i) => i.id === PLATE.id)).toMatchObject({ owned: true, equipped: false });
    const { rows } = await db.pool.query('SELECT price FROM user_cosmetics WHERE telegram_id = $1', [OWNER]);
    expect(rows).toEqual([{ price: PLATE.price }]);
    expect(await codeOf(shop.buy(OWNER, 'nope'))).toBe('unknown_item');
  });

  it('a nameplate must be owned to be worn, and can be taken off', async () => {
    expect(await codeOf(shop.equip(OWNER, 'nameplate', PLATE.id))).toBe('not_owned');
    await shop.buy(OWNER, PLATE.id);
    await shop.equip(OWNER, 'nameplate', PLATE.id);
    expect(await equippedNameplateFile(db.pool, OWNER)).toBe(PLATE.file);
    await shop.equip(OWNER, 'nameplate', null);
    expect(await equippedNameplateFile(db.pool, OWNER)).toBeNull();
  });

  it('a paid item is not granted by asking for it: the answer is an invoice', async () => {
    const res = await shop.buy(OWNER, PAID.id, 'ru');
    expect(res.invoice).toContain(`cos1:${OWNER}:${PAID.id}`);
    expect(res.items.find((i) => i.id === PAID.id)?.owned).toBe(false);
    expect((await shop.buy(OWNER, PLATE.id)).invoice).toBeNull();
    const noPayments = new CosmeticsService({ pool: db.pool });
    expect(await codeOf(noPayments.buy(OWNER, PAID.id))).toBe('payments_unavailable');
  });

  it('pre-checkout refuses a wrong price, payer, currency or item and an item already owned', async () => {
    expect(await shop.checkout(OWNER, pay(OWNER))).toBeNull();
    expect(await shop.checkout(OWNER, pay(OWNER, { total_amount: 1 }))).not.toBeNull();
    expect(await shop.checkout(OWNER, pay(OWNER, { currency: 'USD' }))).not.toBeNull();
    expect(await shop.checkout(7, pay(OWNER))).not.toBeNull(); // somebody else pays for the owner's order
    expect(await shop.checkout(OWNER, pay(OWNER, { invoice_payload: 'junk' }))).not.toBeNull();
    expect(await shop.checkout(OWNER, pay(OWNER, { invoice_payload: `cos1:${OWNER}:${PLATE.id}` }))).not.toBeNull(); // free item
    await shop.completePayment(OWNER, { ...pay(OWNER), telegram_payment_charge_id: 'c0' });
    expect(await shop.checkout(OWNER, pay(OWNER))).not.toBeNull();
  });

  it('a successful payment grants the item once, however often Telegram repeats it', async () => {
    const payment = { ...pay(OWNER), telegram_payment_charge_id: 'charge-1' };
    await shop.completePayment(OWNER, payment);
    await shop.completePayment(OWNER, payment);
    expect((await shop.view(OWNER)).items.find((i) => i.id === PAID.id)?.owned).toBe(true);
    const paid = await db.pool.query('SELECT charge_id, stars FROM cosmetic_payments');
    expect(paid.rows).toEqual([{ charge_id: 'charge-1', stars: PAID.price }]);
    const owned = await db.pool.query('SELECT price FROM user_cosmetics WHERE item_id = $1', [PAID.id]);
    expect(owned.rows).toEqual([{ price: PAID.price }]);
    await expect(shop.completePayment(OWNER, { ...pay(OWNER, { total_amount: 1 }), telegram_payment_charge_id: 'bad' })).rejects.toThrow();
  });

  describe('payments and refunds', () => {
    const refunds: [number, string][] = [];
    let refunding: CosmeticsService;
    const paid = async (id: number, charge: string) => {
      await db.pool.query(
        `INSERT INTO users (telegram_id, first_name, username) VALUES ($1, 'T', $2) ON CONFLICT (telegram_id) DO UPDATE SET username = EXCLUDED.username`,
        [id, `User_${id}`],
      );
      await shop.completePayment(id, { ...pay(id), telegram_payment_charge_id: charge });
    };
    beforeEach(() => {
      refunds.length = 0;
      refunding = new CosmeticsService({
        pool: db.pool,
        refundStars: async (id, charge) => {
          refunds.push([id, charge]);
        },
      });
    });

    it('lists the payments of a user by username, with or without @ and in any case', async () => {
      await paid(OWNER, 'c-a');
      await paid(7, 'c-b');
      const rows = await shop.payments('@user_42');
      expect(rows.map((r) => r.chargeId)).toEqual(['c-a']);
      expect(rows[0]).toMatchObject({ telegramId: OWNER, username: `User_${OWNER}`, itemId: PAID.id, stars: PAID.price, refundedAt: null });
      expect(await shop.payments('USER_7')).toHaveLength(1);
      expect(await shop.payments('nobody')).toEqual([]);
    });

    it('a refund returns the Stars, takes the item away and works once', async () => {
      await paid(OWNER, 'c-1');
      await shop.equip(OWNER, 'nameplate', PAID.id);
      const done = await refunding.refund('c-1');
      expect(done).toMatchObject({ chargeId: 'c-1', itemId: PAID.id });
      expect(refunds).toEqual([[OWNER, 'c-1']]);
      expect((await shop.view(OWNER)).items.find((i) => i.id === PAID.id)).toMatchObject({ owned: false, equipped: false });
      expect((await shop.payments(`User_${OWNER}`))[0]?.refundedAt).not.toBeNull();
      expect(await codeOf(refunding.refund('c-1'))).toBe('already_refunded');
      expect(refunds).toHaveLength(1);
    });

    it('refuses an unknown charge, and does not change anything when Telegram refuses', async () => {
      expect(await codeOf(refunding.refund('nope'))).toBe('unknown_payment');
      expect(await codeOf(shop.refund('nope'))).toBe('payments_unavailable');
      await paid(OWNER, 'c-2');
      const failing = new CosmeticsService({ pool: db.pool, refundStars: async () => Promise.reject(new Error('telegram says no')) });
      await expect(failing.refund('c-2')).rejects.toThrow('telegram says no');
      expect((await shop.view(OWNER)).items.find((i) => i.id === PAID.id)?.owned).toBe(true);
      expect((await shop.payments(`User_${OWNER}`))[0]?.refundedAt).toBeNull();
    });
  });
});
