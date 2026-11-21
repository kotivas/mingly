import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthService } from '../src/auth/service.js';
import { upsertGroup } from '../src/db/repo.js';
import { LobbyHub } from '../src/lobby/hub.js';
import { buildServer } from '../src/server/app.js';
import { FakeMembers } from './helpers/fakes.js';
import { TEST_BOT_TOKEN, buildInitData } from './helpers/initData.js';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from './helpers/db.js';
import { fileURLToPath } from 'node:url';

const CHAT_ID = -1005555555555;

describe.skipIf(!TEST_DATABASE_URL)('HTTP API (postgres)', () => {
  let db: TestDb;
  let app: FastifyInstance;
  let members: FakeMembers;
  let publicId: string;

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await app?.close();
    await db.drop();
  });

  beforeEach(async () => {
    await app?.close();
    await db.pool.query('TRUNCATE users, groups, group_members RESTART IDENTITY CASCADE');
    members = new FakeMembers().set(CHAT_ID, 42, 'member');
    const auth = new AuthService({
      pool: db.pool,
      members,
      botToken: TEST_BOT_TOKEN,
      sessionSecret: 'k'.repeat(40),
      sessionTtlSec: 3600,
      initDataMaxAgeSec: 86_400,
    });
    app = await buildServer({
      auth,
      hub: new LobbyHub({ limits: { min: 2, max: 2 } }),
      publicDir: fileURLToPath(new URL('./fixtures/public/', import.meta.url)),
    });
    const { group } = await upsertGroup(db.pool, {
      telegramChatId: CHAT_ID,
      title: 'Friends',
      createdByTelegramId: 1,
    });
    publicId = group.publicId;
  });

  const login = (initData: string) =>
    app.inject({ method: 'POST', url: '/api/auth', payload: { initData } });

  it('POST /api/auth then GET /api/me', async () => {
    const res = await login(buildInitData({ startParam: publicId }));
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.profile.group.title).toBe('Friends');

    const me = await app.inject({
      method: 'GET',
      url: '/api/me',
      headers: { authorization: `Bearer ${body.token}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual(body.profile);
  });

  it('POST /api/hub works without a room and rejects forged data', async () => {
    await login(buildInitData({ startParam: publicId }));
    const ok = await app.inject({
      method: 'POST',
      url: '/api/hub',
      payload: { initData: buildInitData({ startParam: null }) },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().groups).toHaveLength(1);
    expect(ok.json().groups[0]).toMatchObject({ title: 'Friends', publicId, rating: 1000 });

    const forged = await app.inject({
      method: 'POST',
      url: '/api/hub',
      payload: { initData: buildInitData({ botToken: '1:other' }) },
    });
    expect(forged.statusCode).toBe(401);
  });

  it('GET /api/group-photo serves the image with safe headers, 204 when there is none', async () => {
    const photo = Buffer.from([0xff, 0xd8, 0xff, 1]);
    const withPhotos = await buildServer({
      auth: new AuthService({ pool: db.pool, members, botToken: TEST_BOT_TOKEN, sessionSecret: 'k'.repeat(40), sessionTtlSec: 60, initDataMaxAgeSec: 60 }),
      hub: new LobbyHub({ limits: { min: 2, max: 2 } }),
      groupPhotos: { get: async (id) => (id === publicId ? { type: 'image/jpeg', data: photo } : null) },
      publicDir: fileURLToPath(new URL('./fixtures/public/', import.meta.url)),
    });
    const ok = await withPhotos.inject({ method: 'GET', url: `/api/group-photo/${publicId}` });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toBe('image/jpeg');
    expect(ok.headers['x-content-type-options']).toBe('nosniff');
    expect(ok.rawPayload.equals(photo)).toBe(true);
    expect((await withPhotos.inject({ method: 'GET', url: '/api/group-photo/unknownRoom1' })).statusCode).toBe(204);
    expect((await withPhotos.inject({ method: 'GET', url: '/api/group-photo/a%20b' })).statusCode).toBe(400);
    // Without a photo source the route answers 204 rather than failing.
    expect((await app.inject({ method: 'GET', url: `/api/group-photo/${publicId}` })).statusCode).toBe(204);
    await withPhotos.close();
  });

  it('POST /api/auth accepts an explicit room and still checks membership', async () => {
    const noParam = buildInitData({ startParam: null });
    const res = await app.inject({ method: 'POST', url: '/api/auth', payload: { initData: noParam, room: publicId } });
    expect(res.statusCode).toBe(200);
    const stranger = buildInitData({ startParam: null, user: { id: 99, first_name: 'S' } });
    const denied = await app.inject({ method: 'POST', url: '/api/auth', payload: { initData: stranger, room: publicId } });
    expect(denied.statusCode).toBe(403);
  });

  it('maps auth failures to status codes without leaking details', async () => {
    const cases: Array<[string, number, string]> = [
      [buildInitData({ startParam: publicId, botToken: '1:other' }), 401, 'invalid_init_data'],
      [buildInitData({ startParam: null }), 400, 'no_room'],
      [buildInitData({ startParam: 'nope' }), 404, 'unknown_room'],
      [
        buildInitData({ startParam: publicId, user: { id: 99, first_name: 'Stranger' } }),
        403,
        'not_a_member',
      ],
    ];
    for (const [initData, status, error] of cases) {
      const res = await login(initData);
      expect(res.statusCode).toBe(status);
      expect(res.json()).toEqual({ error });
    }
  });

  it('rejects malformed bodies', async () => {
    for (const payload of [{}, { initData: 5 }, { initData: '' }, { initData: 'x', extra: 1 }]) {
      const res = await app.inject({ method: 'POST', url: '/api/auth', payload });
      expect(res.statusCode).toBe(400);
    }
  });

  it('GET /api/me requires a valid bearer token', async () => {
    for (const headers of [{}, { authorization: 'Bearer nope' }, { authorization: 'Basic abc' }]) {
      const res = await app.inject({ method: 'GET', url: '/api/me', headers });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: 'invalid_session' });
    }
  });

  it('serves health and the static client', async () => {
    expect((await app.inject({ url: '/health' })).json()).toEqual({ ok: true });
    const page = await app.inject({ url: '/' });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('telegram-web-app.js');
    expect((await app.inject({ url: '/app.js' })).statusCode).toBe(200);
  });
});
