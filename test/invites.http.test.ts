import { fileURLToPath } from 'node:url';
import { GrammyError, type Api } from 'grammy';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthService } from '../src/auth/service.js';
import { createInviteSender } from '../src/bot/invites.js';
import { setCanDm, upsertGroup, upsertMember, upsertUser } from '../src/db/repo.js';
import { InviteService, type InviteMessage, type InviteSender } from '../src/invites/service.js';
import { LobbyHub } from '../src/lobby/hub.js';
import { buildServer } from '../src/server/app.js';
import { FakeMembers } from './helpers/fakes.js';
import { TEST_BOT_TOKEN, buildInitData } from './helpers/initData.js';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from './helpers/db.js';

const CHAT_ID = -1005555555555;

describe.skipIf(!TEST_DATABASE_URL)('invitation routes (postgres)', () => {
  let db: TestDb;
  let app: FastifyInstance;
  let sent: InviteMessage[];
  let token: string;
  let bobId: number;

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await app?.close();
    await db.drop();
  });

  beforeEach(async () => {
    await app?.close();
    await db.pool.query('TRUNCATE users, groups, group_members, invites RESTART IDENTITY CASCADE');
    const members = new FakeMembers().set(CHAT_ID, 42, 'member').set(CHAT_ID, 43, 'member');
    const auth = new AuthService({
      pool: db.pool,
      members,
      botToken: TEST_BOT_TOKEN,
      sessionSecret: 'k'.repeat(40),
      sessionTtlSec: 3600,
      initDataMaxAgeSec: 86_400,
    });
    sent = [];
    const sender: InviteSender = {
      async send(m) {
        sent.push(m);
        return 'sent';
      },
    };
    const invites = new InviteService({ pool: db.pool, members, sender, cooldownSec: 3600, maxPerPeriod: 10 });
    app = await buildServer({
      auth,
      invites,
      hub: new LobbyHub({ limits: { min: 2, max: 2 } }),
      publicDir: fileURLToPath(new URL('./fixtures/public/', import.meta.url)),
    });
    const { group } = await upsertGroup(db.pool, { telegramChatId: CHAT_ID, title: 'Friends', createdByTelegramId: 1 });
    const bob = { id: 43, firstName: 'Bob', lastName: null, username: 'bob', languageCode: 'en', photoUrl: null, allowsWriteToPm: true };
    const user = await upsertUser(db.pool, bob);
    bobId = user.id;
    await upsertMember(db.pool, group.id, user.id);
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth',
      payload: { initData: buildInitData({ startParam: group.publicId }) },
    });
    token = res.json().token;
  });

  const auth = () => ({ authorization: `Bearer ${token}` });

  it('lists the people the bot can write to', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/invite/candidates', headers: auth() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      cooldownSec: 3600,
      candidates: [{ userId: bobId, firstName: 'Bob', lastName: null, username: 'bob', photoUrl: null, waitSec: null }],
    });
  });

  it('invites once, then says how long to wait', async () => {
    const first = await app.inject({ method: 'POST', url: '/api/invite', headers: auth(), payload: { userId: bobId } });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ waitSec: 3600 });
    expect(sent).toHaveLength(1);

    const again = await app.inject({ method: 'POST', url: '/api/invite', headers: auth(), payload: { userId: bobId } });
    expect(again.statusCode).toBe(429);
    expect(again.json().error).toBe('already_invited');
    expect(again.json().waitSec).toBeGreaterThan(3500);
  });

  it('needs a session and a well-formed body', async () => {
    const anon = await app.inject({ method: 'POST', url: '/api/invite', payload: { userId: bobId } });
    expect(anon.statusCode).toBe(401);
    for (const payload of [{}, { userId: 'bob' }, { userId: 0 }, { userId: bobId, extra: 1 }]) {
      const res = await app.inject({ method: 'POST', url: '/api/invite', headers: auth(), payload });
      expect(res.statusCode).toBe(400);
    }
    const unknown = await app.inject({ method: 'POST', url: '/api/invite', headers: auth(), payload: { userId: 12345 } });
    expect(unknown.statusCode).toBe(404);
  });

  it('has no invitation routes when the service is not configured', async () => {
    await app.close();
    const auth2 = new AuthService({
      pool: db.pool,
      members: new FakeMembers(),
      botToken: TEST_BOT_TOKEN,
      sessionSecret: 'k'.repeat(40),
      sessionTtlSec: 3600,
      initDataMaxAgeSec: 86_400,
    });
    app = await buildServer({ auth: auth2, hub: new LobbyHub({ limits: { min: 2, max: 2 } }), publicDir: '/nonexistent' });
    const res = await app.inject({ method: 'GET', url: '/api/invite/candidates', headers: auth() });
    expect(res.statusCode).toBe(404);
  });

  it('keeps setCanDm(false) from creating users', async () => {
    await setCanDm(db.pool, { id: 777, firstName: '', lastName: null, username: null, languageCode: null }, false);
    const { rows } = await db.pool.query('SELECT 1 FROM users WHERE telegram_id = 777');
    expect(rows).toHaveLength(0);
  });
});

describe('createInviteSender', () => {
  const message: InviteMessage = {
    toTelegramId: 5,
    language: 'ru-RU',
    inviterName: 'Alex Morgan',
    groupTitle: 'Friends',
    groupPublicId: 'AbCdEf123456',
  };

  function fakeApi(behaviour: () => unknown) {
    const calls: { chatId: number; text: string; extra: any }[] = [];
    const api = {
      sendMessage: async (chatId: number, text: string, extra: unknown) => {
        calls.push({ chatId, text, extra });
        return behaviour();
      },
    } as unknown as Api;
    return { api, calls };
  }

  it('writes in the invitee language with a button into the inviting group', async () => {
    const { api, calls } = fakeApi(() => ({}));
    const sender = createInviteSender(api, { miniAppShortName: 'play', botUsername: async () => 'MinglyApp' });
    expect(await sender.send(message)).toBe('sent');
    expect(calls[0]!.chatId).toBe(5);
    expect(calls[0]!.text).toBe('Alex Morgan приглашает вас сыграть в «Friends»!');
    const button = calls[0]!.extra.reply_markup.inline_keyboard[0][0];
    expect(button.text).toBe('Присоединиться');
    expect(button.url).toBe('https://t.me/MinglyApp/play?startapp=AbCdEf123456&mode=fullscreen');

    await sender.send({ ...message, language: null });
    expect(calls[1]!.text).toBe('Alex Morgan invites you to play in “Friends”!');
    expect(calls[1]!.extra.reply_markup.inline_keyboard[0][0].text).toBe('Join');
  });

  it('reports a blocked bot, and rethrows anything else', async () => {
    const blocked = new GrammyError('x', { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }, 'sendMessage', {});
    const noChat = new GrammyError('x', { ok: false, error_code: 400, description: 'Bad Request: chat not found' }, 'sendMessage', {});
    const flood = new GrammyError('x', { ok: false, error_code: 429, description: 'Too Many Requests' }, 'sendMessage', {});
    const opts = { miniAppShortName: 'play', botUsername: async () => 'MinglyApp' };
    for (const err of [blocked, noChat]) {
      const sender = createInviteSender(fakeApi(() => { throw err; }).api, opts);
      expect(await sender.send(message)).toBe('blocked');
    }
    const sender = createInviteSender(fakeApi(() => { throw flood; }).api, opts);
    await expect(sender.send(message)).rejects.toBe(flood);
  });
});
