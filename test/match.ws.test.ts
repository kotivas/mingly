import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthService } from '../src/auth/service.js';
import { upsertGroup } from '../src/db/repo.js';
import { createDefaultRegistry } from '../src/games/index.js';
import { LobbyHub } from '../src/lobby/hub.js';
import { MatchRunner, type FinishedMatch } from '../src/match/runner.js';
import { buildServer } from '../src/server/app.js';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from './helpers/db.js';
import { FakeMembers } from './helpers/fakes.js';
import { TEST_BOT_TOKEN, buildInitData } from './helpers/initData.js';
import { TestClient } from './helpers/wsClient.js';

const CHAT_ID = -1009999000111;

describe.skipIf(!TEST_DATABASE_URL)('playing a match over WebSocket (postgres)', () => {
  let db: TestDb;
  let app: FastifyInstance | null = null;
  let auth: AuthService;
  let members: FakeMembers;
  let publicId: string;
  let finished: FinishedMatch[];
  let url: string;
  const clients: TestClient[] = [];

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.drop();
  });

  beforeEach(async () => {
    await db.pool.query('TRUNCATE users, groups, group_members, matches, match_players RESTART IDENTITY CASCADE');
    members = new FakeMembers();
    for (const id of [1, 2, 3]) members.set(CHAT_ID, id, 'member');
    auth = new AuthService({
      pool: db.pool,
      members,
      botToken: TEST_BOT_TOKEN,
      sessionSecret: 'm'.repeat(40),
      sessionTtlSec: 3600,
      initDataMaxAgeSec: 86_400,
    });
    const { group } = await upsertGroup(db.pool, { telegramChatId: CHAT_ID, title: 'Friends', createdByTelegramId: 1 });
    publicId = group.publicId;
    finished = [];

    const games = createDefaultRegistry();
    const m = games.require('tictactoe').manifest;
    const hub = new LobbyHub({ limits: { min: m.minPlayers, max: m.maxPlayers } });
    const runner = new MatchRunner({
      pool: db.pool,
      hub,
      games,
      gameId: 'tictactoe',
      onMatchFinished: (match) => {
        finished.push(match);
      },
      log: { error: () => undefined, warn: () => undefined },
    });
    app = await buildServer({
      auth,
      hub,
      matches: runner,
      publicDir: fileURLToPath(new URL('./fixtures/public/', import.meta.url)),
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    url = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/ws`;
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) c.close();
    await app?.close();
    app = null;
  });

  async function connect(telegramId: number, name = `User${telegramId}`): Promise<TestClient> {
    const login = await auth.authenticate(
      buildInitData({ startParam: publicId, user: { id: telegramId, first_name: name } }),
    );
    const c = await TestClient.open(url);
    clients.push(c);
    c.hello(login.token);
    await c.waitFor((m) => m.type === 'welcome');
    return c;
  }

  const latestMatch = (c: TestClient) => c.messages.filter((m) => m.type === 'match').at(-1)?.match;
  const waitMatch = (c: TestClient, pred: (m: any) => boolean) =>
    c.waitFor((m) => m.type === 'match' && pred(m.match)).then((m) => m.match);
  const waitLobby = (c: TestClient) => c.waitFor((m) => m.type === 'state' && m.state.phase === 'lobby' && c.messages.some((x) => x.type === 'match'));

  /** Two connected players who have started a match. */
  async function startTwo() {
    const a = await connect(1);
    const b = await connect(2);
    a.send({ type: 'ready', ready: true });
    b.send({ type: 'ready', ready: true });
    await waitMatch(a, (m) => m.status === 'active');
    await waitMatch(b, (m) => m.status === 'active');
    const welcomeA = a.messages.find((m) => m.type === 'welcome').you;
    const welcomeB = b.messages.find((m) => m.type === 'welcome').you;
    const first = latestMatch(a).turn.active[0] as number;
    const byId = new Map([[welcomeA, a], [welcomeB, b]]);
    const x = byId.get(first)!;
    const o = x === a ? b : a;
    return { a, b, x, o, ids: { x: first, o: first === welcomeA ? welcomeB : welcomeA } };
  }

  it('plays a complete game to a win and returns both players to the lobby', async () => {
    const { x, o } = await startTwo();

    const turns: Array<[TestClient, number]> = [[x, 0], [o, 3], [x, 1], [o, 4], [x, 2]];
    for (const [who, cell] of turns) {
      const before = latestMatch(who).version;
      who.send({ type: 'action', action: { type: 'place', cell } });
      await waitMatch(who, (m) => m.version > before);
    }

    for (const c of [x, o]) {
      const final = await waitMatch(c, (m) => m.status === 'finished');
      expect(final.view.status).toBe('won');
      expect(final.outcome.placements).toHaveLength(2);
      await waitLobby(c);
    }
    expect(finished).toHaveLength(1);
    const row = await db.pool.query("SELECT status, version FROM matches");
    expect(row.rows).toEqual([{ status: 'finished', version: 5 }]);
  });

  it('delivers each player a view with their own mark', async () => {
    const { x, o } = await startTwo();
    expect(latestMatch(x).view.yourMark).toBe('X');
    expect(latestMatch(o).view.yourMark).toBe('O');
  });

  it('answers illegal moves with an error and keeps the match going', async () => {
    const { x, o } = await startTwo();

    o.send({ type: 'action', action: { type: 'place', cell: 0 } });
    await o.waitFor((m) => m.type === 'error' && m.code === 'not_your_turn');

    x.send({ type: 'action', action: { type: 'place', cell: 4 } });
    await waitMatch(o, (m) => m.version === 1);
    o.send({ type: 'action', action: { type: 'place', cell: 4 } });
    await o.waitFor((m) => m.type === 'error' && m.code === 'cell_taken');

    x.send({ type: 'action', action: { type: 'place', cell: 'nope' } });
    x.send({ type: 'action' });
    await x.waitFor((m) => m.type === 'error' && m.code === 'bad_action');
    expect(x.closed).toBeNull();
    expect(latestMatch(x).version).toBe(1);
  });

  it('reports game messages sent when no match is running', async () => {
    const a = await connect(1);
    a.send({ type: 'action', action: { type: 'place', cell: 0 } });
    await a.waitFor((m) => m.type === 'error' && m.code === 'no_match');
    a.send({ type: 'leave_match' });
    // One `no_match` for the action and one for leaving.
    await until(async () => a.messages.filter((m) => m.type === 'error' && m.code === 'no_match').length === 2);
  });

  it('lets a player resign, which counts as a loss', async () => {
    const { x, o, ids } = await startTwo();
    o.send({ type: 'leave_match' });
    const final = await waitMatch(x, (m) => m.status === 'finished');
    expect(final.view.winner).toBe(String(ids.x));
    expect(finished[0]!.placements).toEqual(
      expect.arrayContaining([{ userId: ids.x, place: 1 }, { userId: ids.o, place: 2 }]),
    );
  });

  it('a spectator sees the board but cannot move', async () => {
    const { x } = await startTwo();
    const spectator = await connect(3);
    const m = await waitMatch(spectator, () => true);
    expect(m.seat).toBeNull();
    expect(m.view.yourMark).toBeNull();

    spectator.send({ type: 'action', action: { type: 'place', cell: 0 } });
    await spectator.waitFor((e) => e.type === 'error' && e.code === 'not_a_player');

    x.send({ type: 'action', action: { type: 'place', cell: 8 } });
    const update = await waitMatch(spectator, (mm) => mm.version === 1);
    expect(update.view.board[8]).toBe('X');
  });

  it('closing the app mid-match and coming back resumes the same game', async () => {
    const { x, o, ids } = await startTwo();
    x.send({ type: 'action', action: { type: 'place', cell: 4 } });
    await waitMatch(o, (m) => m.version === 1);

    x.close();
    await o.waitFor((m) => m.type === 'state' && m.state.players.some((p: any) => p.userId === ids.x && !p.online));

    // Users are created in login order, so the internal id equals the Telegram id used here.
    const back = await connect(ids.x);
    const resumed = await waitMatch(back, () => true);
    expect(resumed.version).toBe(1);
    expect(resumed.view.board[4]).toBe('X');
    expect(resumed.seat).not.toBeNull();

    // And the game carries on normally from the restored view.
    o.send({ type: 'action', action: { type: 'place', cell: 0 } });
    await waitMatch(back, (m) => m.version === 2);
  });

  it('forfeits are persisted: a finished match leaves rows with places', async () => {
    const { o } = await startTwo();
    o.send({ type: 'leave_match' });
    await until(async () => (await db.pool.query("SELECT 1 FROM matches WHERE status = 'finished'")).rowCount === 1);
    const places = await db.pool.query('SELECT place FROM match_players ORDER BY place');
    expect(places.rows.map((r) => r.place)).toEqual([1, 2]);
  });

  it('applies the per-connection rate limit to game actions too', async () => {
    const app2 = app!;
    await app2.close();
    // Rebuild with a tiny limit.
    const games = createDefaultRegistry();
    const hub = new LobbyHub({ limits: { min: 2, max: 2 } });
    const runner = new MatchRunner({ pool: db.pool, hub, games, gameId: 'tictactoe', log: { error: () => undefined, warn: () => undefined } });
    app = await buildServer({
      auth, hub, matches: runner,
      publicDir: fileURLToPath(new URL('./fixtures/public/', import.meta.url)),
      socket: { maxMessagesPerSec: 5 },
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    url = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/ws`;

    const a = await connect(1);
    for (let i = 0; i < 12; i++) a.send({ type: 'action', action: { type: 'place', cell: i % 9 } });
    expect((await a.waitClosed()).code).toBe(4429);
  });
});

async function until(cond: () => Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error('Timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}
