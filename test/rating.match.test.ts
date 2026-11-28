import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthService } from '../src/auth/service.js';
import { applyMatchRating } from '../src/db/rating.js';
import type { Db } from '../src/db/pool.js';
import { upsertGroup } from '../src/db/repo.js';
import { createDefaultRegistry } from '../src/games/index.js';
import { LobbyHub } from '../src/lobby/hub.js';
import { MatchRunner, type FinishedMatch } from '../src/match/runner.js';
import type { RatingChange } from '../src/rating/elo.js';
import { buildServer } from '../src/server/app.js';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from './helpers/db.js';
import { FakeMembers } from './helpers/fakes.js';
import { TEST_BOT_TOKEN, buildInitData } from './helpers/initData.js';
import { TestClient } from './helpers/wsClient.js';
import { soloGame } from './helpers/games.js';

const CHAT = -1009999000222;
type Rate = (db: Db, m: FinishedMatch) => Promise<RatingChange[]>;

describe.skipIf(!TEST_DATABASE_URL)('rating after matches (postgres)', () => {
  let db: TestDb;
  let app: FastifyInstance | null = null;
  let auth: AuthService;
  let members: FakeMembers;
  let publicId: string;
  let groupId: number;
  let base: string;
  const clients: TestClient[] = [];

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.drop();
  });

  async function boot(rate: Rate | undefined) {
    const games = createDefaultRegistry();
    const hub = new LobbyHub({ games: [soloGame('tictactoe')] });
    const quiet = { error: () => undefined, warn: () => undefined };
    const runner = new MatchRunner({ pool: db.pool, hub, games, rate, log: quiet });
    app = await buildServer({
      auth,
      hub,
      matches: runner,
      publicDir: fileURLToPath(new URL('./fixtures/public/', import.meta.url)),
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    base = `127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  }

  beforeEach(async () => {
    await db.pool.query('TRUNCATE users, groups, group_members, matches, match_players RESTART IDENTITY CASCADE');
    members = new FakeMembers();
    for (const id of [1, 2, 3]) members.set(CHAT, id, 'member');
    auth = new AuthService({
      pool: db.pool,
      members,
      botToken: TEST_BOT_TOKEN,
      sessionSecret: 'r'.repeat(40),
      sessionTtlSec: 3600,
      initDataMaxAgeSec: 86_400,
    });
    const { group } = await upsertGroup(db.pool, { telegramChatId: CHAT, title: 'Friends', createdByTelegramId: 1 });
    publicId = group.publicId;
    groupId = group.id;
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) c.close();
    await app?.close();
    app = null;
  });

  async function login(telegramId: number) {
    return auth.authenticate(
      buildInitData({ startParam: publicId, user: { id: telegramId, first_name: `User${telegramId}` } }),
    );
  }

  async function connect(telegramId: number): Promise<TestClient> {
    const { token } = await login(telegramId);
    const c = await TestClient.open(`ws://${base}/ws`);
    clients.push(c);
    c.hello(token);
    await c.waitFor((m) => m.type === 'welcome');
    return c;
  }

  const latest = (c: TestClient) => c.messages.filter((m) => m.type === 'match').at(-1)?.match;
  const waitMatch = (c: TestClient, pred: (m: any) => boolean) =>
    c.waitFor((m) => m.type === 'match' && pred(m.match)).then((m) => m.match);

  /** Starts a match between users 1 and 2 and returns the first and second mover. */
  async function start() {
    const a = await connect(1);
    const b = await connect(2);
    a.send({ type: 'ready', ready: true });
    b.send({ type: 'ready', ready: true });
    await waitMatch(a, (m) => m.status === 'active');
    await waitMatch(b, (m) => m.status === 'active');
    const idA = a.messages.find((m) => m.type === 'welcome').you as number;
    const first = latest(a).turn.active[0] as number;
    return first === idA ? { x: a, o: b, xId: idA, oId: 2 } : { x: b, o: a, xId: first, oId: idA };
  }

  async function play(x: TestClient, o: TestClient, cells: number[]) {
    for (const [i, cell] of cells.entries()) {
      const who = i % 2 === 0 ? x : o;
      const before = latest(who).version;
      who.send({ type: 'action', action: { type: 'place', cell } });
      await waitMatch(who, (m) => m.version > before);
    }
  }

  const ratingOf = async (userId: number) =>
    (await db.pool.query('SELECT rating, games_played, wins, draws FROM group_members WHERE group_id = $1 AND user_id = $2', [groupId, userId])).rows[0];

  it('a win moves ratings, and the result message, history and counters agree', async () => {
    await boot(applyMatchRating);
    const { x, o, xId, oId } = await start();
    await play(x, o, [0, 3, 1, 4, 2]);

    const final = await waitMatch(o, (m) => m.status === 'finished');
    expect(final.outcome.ratings).toEqual(
      expect.arrayContaining([
        { userId: xId, before: 1000, after: 1008 },
        { userId: oId, before: 1000, after: 992 },
      ]),
    );
    expect(await ratingOf(xId)).toEqual({ rating: 1008, games_played: 1, wins: 1, draws: 0 });
    expect(await ratingOf(oId)).toEqual({ rating: 992, games_played: 1, wins: 0, draws: 0 });

    const hist = await db.pool.query('SELECT user_id, place, rating_before, rating_after FROM match_players ORDER BY place');
    expect(hist.rows).toEqual([
      { user_id: xId, place: 1, rating_before: 1000, rating_after: 1008 },
      { user_id: oId, place: 2, rating_before: 1000, rating_after: 992 },
    ]);
  });

  it('a draw keeps equal ratings and counts as a draw', async () => {
    await boot(applyMatchRating);
    const { x, o, xId, oId } = await start();
    await play(x, o, [0, 1, 2, 4, 3, 5, 7, 6, 8]);
    const final = await waitMatch(x, (m) => m.status === 'finished');
    expect(final.view.status).toBe('draw');
    expect(final.outcome.ratings.map((r: any) => r.after)).toEqual([1000, 1000]);
    expect(await ratingOf(xId)).toEqual({ rating: 1000, games_played: 1, wins: 0, draws: 1 });
    expect(await ratingOf(oId)).toEqual({ rating: 1000, games_played: 1, wins: 0, draws: 1 });
  });

  it('a resignation is rated as a loss', async () => {
    await boot(applyMatchRating);
    const { x, o, xId, oId } = await start();
    o.send({ type: 'leave_match' });
    await waitMatch(x, (m) => m.status === 'finished');
    expect((await ratingOf(xId)).rating).toBe(1008);
    expect((await ratingOf(oId)).rating).toBe(992);
  });

  it('works without a rate function: no ratings, nothing changes', async () => {
    await boot(undefined);
    const { x, o, xId } = await start();
    o.send({ type: 'leave_match' });
    const final = await waitMatch(x, (m) => m.status === 'finished');
    expect(final.outcome.ratings).toBeUndefined();
    expect(await ratingOf(xId)).toEqual({ rating: 1000, games_played: 0, wins: 0, draws: 0 });
  });

  it('a rating failure still records the match and undoes the partial rating write', async () => {
    const failing: Rate = async (tx, m) => {
      await tx.query('UPDATE group_members SET rating = 5 WHERE group_id = $1', [m.groupId]);
      throw new Error('boom');
    };
    await boot(failing);
    const { x, o, xId, oId } = await start();
    o.send({ type: 'leave_match' });
    const final = await waitMatch(x, (m) => m.status === 'finished');
    expect(final.outcome.ratings).toBeUndefined();
    expect(final.outcome.placements).toHaveLength(2);
    expect((await ratingOf(xId)).rating).toBe(1000);
    expect((await ratingOf(oId)).rating).toBe(1000);
    const row = await db.pool.query('SELECT status FROM matches');
    expect(row.rows).toEqual([{ status: 'finished' }]);
  });

  it('ratings accumulate over several matches', async () => {
    await boot(applyMatchRating);
    for (let i = 0; i < 2; i++) {
      const { x, o } = await start();
      o.send({ type: 'leave_match' });
      await waitMatch(x, (m) => m.status === 'finished' && m.version > 0);
      // Back to the lobby before the next round.
      await x.waitFor((m) => m.type === 'state' && m.state.phase === 'lobby' && m.state.players.every((p: any) => !p.ready));
      x.close();
      o.close();
      await new Promise((r) => setTimeout(r, 50));
    }
    const total = await db.pool.query('SELECT sum(games_played)::int AS g, sum(rating)::int AS r FROM group_members');
    expect(total.rows[0]).toEqual({ g: 4, r: 2000 });
  });

  describe('GET /api/leaderboard', () => {
    const get = async (token?: string) => {
      const res = await fetch(`http://${base}/api/leaderboard`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      return { status: res.status, body: (await res.json()) as any };
    };

    it('lists members by rating, with counters', async () => {
      await boot(applyMatchRating);
      const { x, o, xId } = await start();
      o.send({ type: 'leave_match' });
      await waitMatch(x, (m) => m.status === 'finished');
      const third = await login(3);

      const { status, body } = await get(third.token);
      expect(status).toBe(200);
      expect(body.players.map((p: any) => [p.userId, p.rating, p.gamesPlayed, p.wins])).toEqual([
        [xId, 1008, 1, 1],
        [3, 1000, 0, 0],
        [xId === 1 ? 2 : 1, 992, 1, 0],
      ]);
      expect(body.players[0]).toMatchObject({ firstName: `User${xId}`, lastName: null });
    });

    it('requires a valid session and an active membership', async () => {
      await boot(applyMatchRating);
      expect((await get()).status).toBe(401);
      expect((await get('nope')).status).toBe(401);

      const t = await login(3);
      await db.pool.query('UPDATE group_members SET is_active = false WHERE user_id = $1', [t.profile.user.id]);
      expect((await get(t.token)).status).toBe(401);
    });

    it('hides members who left the group', async () => {
      await boot(applyMatchRating);
      const t = await login(1);
      const other = await login(2);
      await db.pool.query('UPDATE group_members SET is_active = false WHERE user_id = $1', [other.profile.user.id]);
      const { body } = await get(t.token);
      expect(body.players.map((p: any) => p.userId)).toEqual([t.profile.user.id]);
    });
  });
});
