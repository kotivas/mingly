import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthError, AuthService } from '../src/auth/service.js';
import { verifySession } from '../src/auth/session.js';
import { upsertGroup } from '../src/db/repo.js';
import { FakeMembers } from './helpers/fakes.js';
import { TEST_BOT_TOKEN, buildInitData } from './helpers/initData.js';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from './helpers/db.js';

const SECRET = 's'.repeat(40);
const NOW = 1_700_000_000;
const CHAT_ID = -1001234567890;

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return err instanceof AuthError ? err.code : `unexpected:${String(err)}`;
  }
  return 'no_error';
}

describe.skipIf(!TEST_DATABASE_URL)('AuthService (postgres)', () => {
  let db: TestDb;
  let members: FakeMembers;
  let auth: AuthService;
  let publicId: string;
  const errors: unknown[] = [];

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.drop();
  });

  beforeEach(async () => {
    await db.pool.query('TRUNCATE users, groups, group_members RESTART IDENTITY CASCADE');
    members = new FakeMembers().set(CHAT_ID, 42, 'member');
    errors.length = 0;
    auth = new AuthService({
      pool: db.pool,
      members,
      botToken: TEST_BOT_TOKEN,
      sessionSecret: SECRET,
      sessionTtlSec: 3600,
      initDataMaxAgeSec: 86_400,
      nowSec: () => NOW,
      onError: (e) => errors.push(e),
    });
    const { group } = await upsertGroup(db.pool, {
      telegramChatId: CHAT_ID,
      title: 'Friends',
      createdByTelegramId: 1,
    });
    publicId = group.publicId;
  });

  const init = (over: Parameters<typeof buildInitData>[0] = {}) =>
    buildInitData({ authDate: NOW, startParam: publicId, ...over });

  it('authenticates a member and creates user + profile with defaults', async () => {
    const res = await auth.authenticate(init());

    expect(res.profile.user).toMatchObject({ telegramId: 42, firstName: 'Test', lastName: 'User' });
    expect(res.profile.group).toEqual({ publicId, title: 'Friends', memberCount: 1 });
    expect(res.profile.member).toEqual({ rating: 1000, rank: 1, gamesPlayed: 0, wins: 0, draws: 0 });
    expect(res.expiresAt).toBe(NOW + 3600);

    const claims = verifySession(res.token, SECRET, NOW);
    expect(claims.uid).toBe(res.profile.user.id);

    const counts = await db.pool.query(
      'SELECT (SELECT count(*) FROM users) AS u, (SELECT count(*) FROM group_members) AS m',
    );
    expect(counts.rows[0]).toEqual({ u: 1, m: 1 });
  });

  it('is idempotent and keeps progress on re-login, refreshing the user name', async () => {
    const first = await auth.authenticate(init());
    await db.pool.query('UPDATE group_members SET rating = 1234, games_played = 5, wins = 3, draws = 1');

    const second = await auth.authenticate(
      init({ user: { id: 42, first_name: 'Renamed', username: 'new_name' } }),
    );
    expect(second.profile.user.id).toBe(first.profile.user.id);
    expect(second.profile.user.firstName).toBe('Renamed');
    expect(second.profile.user.lastName).toBeNull();
    expect(second.profile.member).toEqual({ rating: 1234, rank: 1, gamesPlayed: 5, wins: 3, draws: 1 });
    expect((await db.pool.query('SELECT 1 FROM users')).rowCount).toBe(1);
  });

  it('reports the place in the group and the member count, in leaderboard order', async () => {
    for (const id of [1, 2, 3]) members.set(CHAT_ID, id, 'member');
    const logins: Record<number, Awaited<ReturnType<AuthService['authenticate']>>> = {};
    for (const id of [1, 2, 3]) {
      logins[id] = await auth.authenticate(init({ user: { id, first_name: `U${id}` } }));
    }
    const uid = (id: number) => logins[id]!.profile.user.id;
    await db.pool.query('UPDATE group_members SET rating = 1100, wins = 2 WHERE user_id = $1', [uid(2)]);
    await db.pool.query('UPDATE group_members SET rating = 900 WHERE user_id = $1', [uid(1)]);

    const gid = (await db.pool.query('SELECT id FROM groups')).rows[0].id as number;
    const claimsOf = (id: number) => ({ uid: uid(id), gid, iat: NOW, exp: NOW + 10 });

    const places = await Promise.all([1, 2, 3].map(async (id) => (await auth.profile(claimsOf(id))).member.rank));
    expect(places).toEqual([3, 1, 2]);
    const board = await auth.leaderboard(claimsOf(1));
    expect(board.map((p) => p.userId)).toEqual([uid(2), uid(3), uid(1)]);
    expect((await auth.profile(claimsOf(1))).group.memberCount).toBe(3);
  });

  it('does not count members who left when ranking', async () => {
    members.set(CHAT_ID, 1, 'member');
    const a = await auth.authenticate(init());
    const b = await auth.authenticate(init({ user: { id: 1, first_name: 'Other' } }));
    await db.pool.query('UPDATE group_members SET rating = 2000 WHERE user_id = $1', [b.profile.user.id]);
    expect((await auth.authenticate(init())).profile.member.rank).toBe(2);
    await db.pool.query('UPDATE group_members SET is_active = false WHERE user_id = $1', [b.profile.user.id]);
    const after = await auth.authenticate(init());
    expect(after.profile.member.rank).toBe(1);
    expect(after.profile.group.memberCount).toBe(1);
    expect(a.profile.user.id).toBe(after.profile.user.id);
  });

  it('keeps separate profiles for the same user in different groups', async () => {
    const other = await upsertGroup(db.pool, {
      telegramChatId: -1009999999999,
      title: 'Work',
      createdByTelegramId: 1,
    });
    members.set(-1009999999999, 42, 'member');

    const a = await auth.authenticate(init());
    await db.pool.query(
      'UPDATE group_members SET rating = 1500 WHERE group_id = (SELECT id FROM groups WHERE public_id = $1)',
      [publicId],
    );
    const b = await auth.authenticate(init({ startParam: other.group.publicId }));

    expect(b.profile.user.id).toBe(a.profile.user.id);
    expect(b.profile.group.title).toBe('Work');
    expect(b.profile.member.rating).toBe(1000);
  });

  it('lets the user pick the room explicitly, still checking membership', async () => {
    const other = await upsertGroup(db.pool, {
      telegramChatId: -1009999999999,
      title: 'Work',
      createdByTelegramId: 1,
    });
    const noParam = init({ startParam: null });
    expect(await codeOf(auth.authenticate(noParam))).toBe('no_room');
    // Not a member of the picked group: refused.
    expect(await codeOf(auth.authenticate(noParam, other.group.publicId))).toBe('not_a_member');
    members.set(-1009999999999, 42, 'member');
    const res = await auth.authenticate(noParam, other.group.publicId);
    expect(res.profile.group.title).toBe('Work');
    expect(await codeOf(auth.authenticate(noParam, 'nope'))).toBe('unknown_room');
  });

  it('hub: lists groups best rating first, averages only groups with games, writes nothing', async () => {
    const other = await upsertGroup(db.pool, {
      telegramChatId: -1009999999999,
      title: 'Work',
      createdByTelegramId: 1,
    });
    const third = await upsertGroup(db.pool, {
      telegramChatId: -1008888888888,
      title: 'Empty',
      createdByTelegramId: 1,
    });
    members.set(-1009999999999, 42, 'member').set(-1008888888888, 42, 'member');
    await auth.authenticate(init());
    await auth.authenticate(init({ startParam: other.group.publicId }));
    await auth.authenticate(init({ startParam: third.group.publicId }));
    await db.pool.query(
      'UPDATE group_members SET rating = 1200, games_played = 4, wins = 3 WHERE group_id = (SELECT id FROM groups WHERE public_id = $1)',
      [publicId],
    );
    await db.pool.query(
      'UPDATE group_members SET rating = 1100, games_played = 2 WHERE group_id = (SELECT id FROM groups WHERE public_id = $1)',
      [other.group.publicId],
    );
    await db.pool.query(
      'UPDATE group_members SET is_active = false WHERE group_id = (SELECT id FROM groups WHERE public_id = $1)',
      [third.group.publicId],
    );

    const before = (await db.pool.query('SELECT count(*)::int AS n FROM users')).rows[0].n;
    const hub = await auth.hub(init({ startParam: null }));
    expect(hub.groups.map((g) => [g.title, g.rating, g.rank, g.memberCount])).toEqual([
      ['Friends', 1200, 1, 1],
      ['Work', 1100, 1, 1],
    ]);
    expect(hub.averageRating).toBe(1150);
    expect(hub.user.firstName).toBe('Test');
    expect((await db.pool.query('SELECT count(*)::int AS n FROM users')).rows[0].n).toBe(before);
  });

  it('hub: only the configured owner is marked as owner', async () => {
    const asOwner = new AuthService({
      pool: db.pool,
      members,
      botToken: TEST_BOT_TOKEN,
      sessionSecret: SECRET,
      sessionTtlSec: 3600,
      initDataMaxAgeSec: 86_400,
      nowSec: () => NOW,
      ownerTelegramId: 42,
    });
    expect((await auth.hub(init({ user: { id: 42, first_name: 'Test' } }))).owner).toBe(false);
    expect((await asOwner.hub(init({ user: { id: 42, first_name: 'Test' } }))).owner).toBe(true);
    expect((await asOwner.hub(init({ user: { id: 43, first_name: 'Other' } }))).owner).toBe(false);
  });

  it('hub: a user the platform has never seen gets an empty page', async () => {
    const hub = await auth.hub(init({ user: { id: 777, first_name: 'New' } }));
    expect(hub).toMatchObject({ groups: [], averageRating: null });
    expect((await db.pool.query('SELECT 1 FROM users WHERE telegram_id = 777')).rowCount).toBe(0);
  });

  it('hub: rejects forged initData', async () => {
    expect(await codeOf(auth.hub(init({ botToken: '1:other' })))).toBe('invalid_init_data');
  });

  it('rejects users who are not in the group and creates nothing', async () => {
    const code = await codeOf(auth.authenticate(init({ user: { id: 99, first_name: 'Stranger' } })));
    expect(code).toBe('not_a_member');
    expect((await db.pool.query('SELECT 1 FROM users')).rowCount).toBe(0);
    expect((await db.pool.query('SELECT 1 FROM group_members')).rowCount).toBe(0);
  });

  it('rejects users who left or were kicked', async () => {
    for (const status of ['left', 'kicked'] as const) {
      members.set(CHAT_ID, 42, status);
      expect(await codeOf(auth.authenticate(init()))).toBe('not_a_member');
    }
  });

  it('admits administrators and creators', async () => {
    for (const status of ['administrator', 'creator'] as const) {
      members.set(CHAT_ID, 42, status);
      await expect(auth.authenticate(init())).resolves.toBeDefined();
    }
  });

  it('requires a known room in start_param', async () => {
    expect(await codeOf(auth.authenticate(init({ startParam: null })))).toBe('no_room');
    expect(await codeOf(auth.authenticate(init({ startParam: 'doesNotExist1' })))).toBe(
      'unknown_room',
    );
    expect(await codeOf(auth.authenticate(init({ startParam: "x'; DROP TABLE users;--" })))).toBe(
      'unknown_room',
    );
    expect((await db.pool.query('SELECT 1 FROM groups')).rowCount).toBe(1);
  });

  it('maps bad, forged and stale initData to auth errors', async () => {
    expect(await codeOf(auth.authenticate('garbage'))).toBe('invalid_init_data');
    expect(await codeOf(auth.authenticate(init({ botToken: '1:other' })))).toBe(
      'invalid_init_data',
    );
    expect(await codeOf(auth.authenticate(init({ authDate: NOW - 90_000 })))).toBe(
      'init_data_expired',
    );
    expect(members.calls).toBe(0);
  });

  it('reports room_unavailable when Telegram cannot answer', async () => {
    members.failWith = new Error('Bad Request: chat not found');
    expect(await codeOf(auth.authenticate(init()))).toBe('room_unavailable');
    expect(errors).toHaveLength(1);
  });

  it('passes the chat tag and admin flag to the socket identity', async () => {
    members.set(CHAT_ID, 42, 'administrator').setTag(CHAT_ID, 42, 'Boss');
    const { token } = await auth.authenticate(init());
    const id = await auth.authorizeSocket(token);
    expect(id.user).toMatchObject({ tag: 'Boss', isAdmin: true });
    members.set(CHAT_ID, 42, 'member');
    expect((await auth.authorizeSocket(token)).user).toMatchObject({ isAdmin: false });
  });

  it('marks the socket of the test group, and only that one', async () => {
    const { token } = await auth.authenticate(init());
    expect((await auth.authorizeSocket(token)).testGroup).toBe(false);
    const forTest = (chatId: number | null) =>
      new AuthService({
        pool: db.pool,
        members,
        botToken: TEST_BOT_TOKEN,
        sessionSecret: SECRET,
        sessionTtlSec: 3600,
        initDataMaxAgeSec: 86_400,
        nowSec: () => NOW,
        testGroupChatId: chatId,
      });
    expect((await forTest(CHAT_ID).authorizeSocket(token)).testGroup).toBe(true);
    expect((await forTest(CHAT_ID + 1).authorizeSocket(token)).testGroup).toBe(false);
  });

  it('serves the profile for a valid session and rejects forged or unknown ones', async () => {
    const { token } = await auth.authenticate(init());
    const claims = auth.verifyToken(token);
    expect((await auth.profile(claims)).user.firstName).toBe('Test');

    expect(() => auth.verifyToken(token + 'x')).toThrow(AuthError);
    expect(() => auth.verifyToken('nonsense')).toThrow(AuthError);

    await db.pool.query('UPDATE group_members SET is_active = false');
    expect(await codeOf(auth.profile(claims))).toBe('invalid_session');
  });

  it('expires sessions after the TTL', async () => {
    const { token } = await auth.authenticate(init());
    const later = new AuthService({
      pool: db.pool,
      members,
      botToken: TEST_BOT_TOKEN,
      sessionSecret: SECRET,
      sessionTtlSec: 3600,
      initDataMaxAgeSec: 86_400,
      nowSec: () => NOW + 3600,
    });
    expect(() => later.verifyToken(token)).toThrow(AuthError);
  });
});
