import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthError, AuthService } from '../src/auth/service.js';
import { CATALOG } from '../src/cosmetics/catalog.js';
import { CosmeticsError, CosmeticsService, equippedNameplateFile } from '../src/cosmetics/service.js';
import { FakeMembers } from './helpers/fakes.js';
import { TEST_BOT_TOKEN, buildInitData } from './helpers/initData.js';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from './helpers/db.js';

const NOW = 1_700_000_000;
const OWNER = 42;
const PLATE = CATALOG[0]!;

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
  });
  afterAll(async () => {
    await db.drop();
  });
  beforeEach(async () => {
    await db.pool.query('TRUNCATE user_cosmetics, user_equipment');
    shop = new CosmeticsService({ pool: db.pool });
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
});
