import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GameCatalog, MIN_SAMPLES } from '../src/games/catalog.js';
import { GameRegistry } from '../src/games/plugin.js';
import { liarsDice } from '../src/games/liars-dice/server.js';
import { blackjack } from '../src/games/blackjack/server.js';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from './helpers/db.js';

describe.skipIf(!TEST_DATABASE_URL)('game catalog (postgres)', () => {
  let db: TestDb;
  let catalog: GameCatalog;
  let groupId: number;

  beforeAll(async () => {
    db = await createTestDb();
    const registry = new GameRegistry();
    registry.register(blackjack);
    registry.register(liarsDice); // availability 'test': not offered to every group
    catalog = new GameCatalog({ pool: db.pool, games: registry });
    const { rows } = await db.pool.query(
      `INSERT INTO groups (public_id, telegram_chat_id, title) VALUES ('g', 1, 'G') RETURNING id`,
    );
    groupId = rows[0].id as number;
  });
  afterAll(() => db.drop());
  beforeEach(() => db.pool.query('DELETE FROM matches'));

  const finished = (game: string, seconds: number, status = 'finished') =>
    db.pool.query(
      `INSERT INTO matches (group_id, game_id, status, seed, state, started_at, finished_at)
       VALUES ($1, $2, $3, 1, '{}', now() - make_interval(secs => $4), now())`,
      [groupId, game, status, seconds],
    );

  it('lists only public games, with limits and no average yet', async () => {
    const list = await catalog.list();
    expect(list.map((g) => g.id)).toEqual(['blackjack']);
    expect(list[0]).toMatchObject({ minPlayers: 2, maxPlayers: 6, turnSec: 30, avgSec: null });
  });

  it('averages finished matches once there are enough, ignoring aborted ones', async () => {
    for (let i = 0; i < MIN_SAMPLES - 1; i++) await finished('blackjack', 100);
    expect((await catalog.list())[0]!.avgSec).toBeNull();
    await finished('blackjack', 400);
    await finished('blackjack', 9999, 'aborted');
    expect((await catalog.list())[0]!.avgSec).toBe(Math.round((100 * (MIN_SAMPLES - 1) + 400) / MIN_SAMPLES));
  });
});
