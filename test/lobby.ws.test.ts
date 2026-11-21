import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthService } from '../src/auth/service.js';
import { upsertGroup } from '../src/db/repo.js';
import { LobbyHub } from '../src/lobby/hub.js';
import { buildServer, type ServerDeps } from '../src/server/app.js';
import { WS_CLOSE } from '../src/server/ws.js';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from './helpers/db.js';
import { FakeMembers } from './helpers/fakes.js';
import { TEST_BOT_TOKEN, buildInitData } from './helpers/initData.js';
import { TestClient } from './helpers/wsClient.js';

const CHAT_ID = -1007777777777;

describe.skipIf(!TEST_DATABASE_URL)('lobby WebSocket (postgres)', () => {
  let db: TestDb;
  let members: FakeMembers;
  let auth: AuthService;
  let publicId: string;
  let app: FastifyInstance | null = null;
  let hub: LobbyHub;
  let clock: number;
  let started: Array<[number, number[]]>;
  const clients: TestClient[] = [];

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.drop();
  });

  beforeEach(async () => {
    await db.pool.query('TRUNCATE users, groups, group_members RESTART IDENTITY CASCADE');
    members = new FakeMembers();
    for (const id of [1, 2, 3, 4]) members.set(CHAT_ID, id, 'member');
    auth = new AuthService({
      pool: db.pool,
      members,
      botToken: TEST_BOT_TOKEN,
      sessionSecret: 'w'.repeat(40),
      sessionTtlSec: 3600,
      initDataMaxAgeSec: 86_400,
    });
    const { group } = await upsertGroup(db.pool, {
      telegramChatId: CHAT_ID,
      title: 'Friends',
      createdByTelegramId: 1,
    });
    publicId = group.publicId;
    clock = 0;
    started = [];
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) c.close();
    await app?.close();
    app = null;
  });

  async function start(
    over: { socket?: ServerDeps['socket']; maxConnectionsPerUser?: number } = {},
  ): Promise<string> {
    hub = new LobbyHub({
      limits: { min: 2, max: 2 },
      graceMs: 10_000,
      maxConnectionsPerUser: over.maxConnectionsPerUser ?? 5,
      now: () => clock,
      onMatchStart: (g, p) => started.push([g, p]),
    });
    app = await buildServer({
      auth,
      hub,
      publicDir: fileURLToPath(new URL('./fixtures/public/', import.meta.url)),
      socket: over.socket,
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;
    return `ws://127.0.0.1:${port}/ws`;
  }

  async function tokenFor(telegramId: number): Promise<string> {
    const res = await auth.authenticate(
      buildInitData({
        startParam: publicId,
        user: { id: telegramId, first_name: `User${telegramId}` },
      }),
    );
    return res.token;
  }

  async function join(url: string, telegramId: number): Promise<TestClient> {
    const c = await TestClient.open(url);
    clients.push(c);
    c.hello(await tokenFor(telegramId));
    await c.waitFor((m) => m.type === 'welcome');
    return c;
  }

  const byName = (state: any, name: string) =>
    state.players.find((p: any) => p.firstName === name);

  it('two players see each other, press Ready, and the match starts for both', async () => {
    const url = await start();
    const a = await join(url, 1);
    const stateA = await a.waitFor((m) => m.type === 'state');
    expect(stateA.state.players.map((p: any) => p.firstName)).toEqual(['User1']);

    const b = await join(url, 2);
    // The broadcast may already have arrived while `join` was waiting, so search the whole log.
    const both = (await a.waitFor((m) => m.type === 'state' && m.state.players.length === 2)).state;
    expect(both.players.every((p: any) => p.online && !p.ready)).toBe(true);
    expect((await b.waitFor((m) => m.type === 'state')).state.players).toHaveLength(2);

    a.send({ type: 'ready', ready: true });
    const afterA = await b.nextState((s) => byName(s, 'User1').ready);
    expect(afterA.phase).toBe('lobby');

    b.send({ type: 'ready', ready: true });
    for (const c of [a, b]) {
      const s = (await c.waitFor((m) => m.type === 'state' && m.state.phase === 'playing')).state;
      expect(s.match.players).toHaveLength(2);
      expect(s.players.every((p: any) => p.inMatch && !p.ready)).toBe(true);
    }
    expect(started).toHaveLength(1);
    expect(started[0]![1]).toHaveLength(2);
  });

  it('answers a vote outside a vote, and a malformed vote, with errors', async () => {
    const url = await start();
    const a = await join(url, 1);
    a.send({ type: 'vote', game: 'tictactoe' });
    expect((await a.waitFor((m) => m.type === 'error' && m.code === 'not_voting')).code).toBe('not_voting');
    a.send({ type: 'vote', game: 5 });
    expect((await a.waitFor((m) => m.type === 'error' && m.code === 'unknown_message')).code).toBe('unknown_message');
  });

  it('welcome carries the internal user id used to find yourself in the state', async () => {
    const url = await start();
    const a = await join(url, 1);
    const welcome = await a.waitFor((m) => m.type === 'welcome');
    const state = (await a.waitFor((m) => m.type === 'state')).state;
    expect(state.players.find((p: any) => p.userId === welcome.you).firstName).toBe('User1');
  });

  it('a player who closes the app shows as offline and returns with state intact', async () => {
    const url = await start();
    const a = await join(url, 1);
    const b = await join(url, 2);
    a.send({ type: 'ready', ready: true });
    await b.nextState((s) => byName(s, 'User1').ready);

    a.close();
    const off = await b.nextState((s) => !byName(s, 'User1').online);
    expect(byName(off, 'User1').ready).toBe(true);

    const a2 = await join(url, 1);
    const back = await a2.waitFor((m) => m.type === 'state');
    expect(byName(back.state, 'User1')).toMatchObject({ online: true, ready: true });
  });

  it('drops a player who stays away longer than the grace period', async () => {
    const url = await start();
    const a = await join(url, 1);
    const b = await join(url, 2);
    a.close();
    await b.nextState((s) => !byName(s, 'User1').online);

    clock = 10_000;
    hub.sweep();
    const s = await b.nextState((st) => st.players.length === 1);
    expect(s.players[0].firstName).toBe('User2');
  });

  it('rooms of different groups are isolated', async () => {
    const other = await upsertGroup(db.pool, {
      telegramChatId: -1008888888888,
      title: 'Other',
      createdByTelegramId: 1,
    });
    members.set(-1008888888888, 3, 'member');
    const url = await start();
    const a = await join(url, 1);

    const c = await TestClient.open(url);
    clients.push(c);
    const res = await auth.authenticate(
      buildInitData({ startParam: other.group.publicId, user: { id: 3, first_name: 'User3' } }),
    );
    c.hello(res.token);
    const state = (await c.waitFor((m) => m.type === 'state')).state;
    expect(state.players.map((p: any) => p.firstName)).toEqual(['User3']);
    expect(a.messages.filter((m) => m.type === 'state').at(-1).state.players).toHaveLength(1);
  });

  describe('authorization', () => {
    it('rejects an invalid token with 4401', async () => {
      const url = await start();
      const c = await TestClient.open(url);
      clients.push(c);
      c.hello('garbage');
      expect(await c.waitClosed()).toMatchObject({ code: WS_CLOSE.invalidSession });
      expect(c.messages).toContainEqual({ type: 'error', code: 'invalid_session' });
      expect(hub.roomCount()).toBe(0);
    });

    it('re-checks Telegram membership on connect, closes with 4403 and deactivates the profile', async () => {
      const url = await start();
      const token = await tokenFor(1);
      members.set(CHAT_ID, 1, 'kicked');

      const c = await TestClient.open(url);
      clients.push(c);
      c.hello(token);
      expect(await c.waitClosed()).toMatchObject({ code: WS_CLOSE.notAMember });
      expect(hub.roomCount()).toBe(0);

      const row = await db.pool.query('SELECT is_active FROM group_members');
      expect(row.rows[0].is_active).toBe(false);

      // The old session no longer works over HTTP either.
      const me = await app!.inject({
        url: '/api/me',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(me.statusCode).toBe(401);

      // Joining the group again restores access through the normal login.
      members.set(CHAT_ID, 1, 'member');
      await expect(tokenFor(1)).resolves.toBeTypeOf('string');
      expect((await db.pool.query('SELECT is_active FROM group_members')).rows[0].is_active).toBe(true);
    });

    it('asks the client to retry (4503) when Telegram cannot answer', async () => {
      const url = await start();
      const token = await tokenFor(1);
      members.failWith = new Error('Bad Gateway');
      const c = await TestClient.open(url);
      clients.push(c);
      c.hello(token);
      expect(await c.waitClosed()).toMatchObject({ code: WS_CLOSE.roomUnavailable });
    });

    it('closes with 4408 when no hello arrives in time', async () => {
      const url = await start({ socket: { helloTimeoutMs: 100 } });
      const c = await TestClient.open(url);
      clients.push(c);
      expect(await c.waitClosed()).toMatchObject({ code: WS_CLOSE.helloTimeout });
    });

    it('closes with 4400 when the first message is not hello', async () => {
      const url = await start();
      const c = await TestClient.open(url);
      clients.push(c);
      c.send({ type: 'ready', ready: true });
      expect(await c.waitClosed()).toMatchObject({ code: WS_CLOSE.badProtocol });
      expect(hub.roomCount()).toBe(0);
    });

    it('does not let a client act before authorization finishes', async () => {
      const url = await start();
      const token = await tokenFor(1);
      const c = await TestClient.open(url);
      clients.push(c);
      c.hello(token);
      c.send({ type: 'ready', ready: true }); // sent while the server is still authorizing
      await c.waitFor((m) => m.type === 'state');
      const me = (await c.nextState(() => true, 300).catch(() => null)) ?? c.messages.at(-1).state;
      expect(me.players[0].ready).toBe(false);
    });

    it('limits simultaneous connections per user with 4429', async () => {
      const url = await start({ maxConnectionsPerUser: 2 });
      await join(url, 1);
      await join(url, 1);
      const third = await TestClient.open(url);
      clients.push(third);
      third.hello(await tokenFor(1));
      expect(await third.waitClosed()).toMatchObject({ code: WS_CLOSE.rateLimited });
      expect(third.messages).toContainEqual({ type: 'error', code: 'too_many_connections' });
    });
  });

  describe('protocol hardening', () => {
    it('answers malformed JSON with an error and keeps the connection', async () => {
      const url = await start();
      const a = await join(url, 1);
      a.send('{not json');
      a.send({ type: 5 });
      a.send({ type: 'ready', ready: 'yes' });
      a.send({ type: 'nope' });
      await a.waitFor((m) => m.type === 'error' && m.code === 'unknown_message');
      expect(a.messages.filter((m) => m.type === 'error').map((m) => m.code)).toEqual([
        'bad_message',
        'bad_message',
        'unknown_message',
        'unknown_message',
      ]);
      expect(a.closed).toBeNull();
    });

    it('closes on binary frames (1003)', async () => {
      const url = await start();
      const c = await TestClient.open(url);
      clients.push(c);
      c.ws.send(Buffer.from([1, 2, 3]));
      expect(await c.waitClosed()).toMatchObject({ code: 1003 });
    });

    it('closes on oversized messages (1009)', async () => {
      const url = await start();
      const c = await TestClient.open(url);
      clients.push(c);
      c.send('x'.repeat(5000));
      expect(await c.waitClosed()).toMatchObject({ code: 1009 });
    });

    it('closes clients that flood messages (4429)', async () => {
      const url = await start({ socket: { maxMessagesPerSec: 5 } });
      const a = await join(url, 1);
      for (let i = 0; i < 12; i++) a.send({ type: 'ready', ready: i % 2 === 0 });
      expect(await a.waitClosed()).toMatchObject({ code: WS_CLOSE.rateLimited });
    });

    it('drops connections that stop answering pings', async () => {
      const url = await start({ socket: { heartbeatMs: 50 } });
      const c = await TestClient.open(url, { autoPong: false });
      clients.push(c);
      const closed = await c.waitClosed(3000);
      expect(closed.code).toBe(1006);
    });

    it('keeps healthy connections alive across heartbeats', async () => {
      const url = await start({ socket: { heartbeatMs: 50 } });
      const a = await join(url, 1);
      await new Promise((r) => setTimeout(r, 300));
      expect(a.closed).toBeNull();
    });
  });
});
