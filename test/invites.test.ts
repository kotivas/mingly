import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthError } from '../src/auth/service.js';
import { InviteError, InviteService, type InviteMessage, type InviteSender } from '../src/invites/service.js';
import { setCanDm, upsertGroup, upsertMember, upsertUser } from '../src/db/repo.js';
import { FakeMembers } from './helpers/fakes.js';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from './helpers/db.js';

const CHAT_ID = -1001234567890;
const COOLDOWN = 3600;

class FakeSender implements InviteSender {
  sent: InviteMessage[] = [];
  next: 'sent' | 'blocked' | Error = 'sent';
  async send(m: InviteMessage) {
    if (this.next instanceof Error) throw this.next;
    if (this.next === 'sent') this.sent.push(m);
    return this.next;
  }
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof InviteError) return err.code;
    if (err instanceof AuthError) return err.code;
    return `unexpected:${String(err)}`;
  }
  return 'no_error';
}

describe.skipIf(!TEST_DATABASE_URL)('InviteService (postgres)', () => {
  let db: TestDb;
  let members: FakeMembers;
  let sender: FakeSender;
  let service: InviteService;
  let groupId: number;
  let publicId: string;
  const ids: Record<string, number> = {};

  const tg = (id: number, firstName: string, lang: string | null = 'en') => ({
    id,
    firstName,
    lastName: null,
    username: null,
    languageCode: lang,
    photoUrl: null,
    allowsWriteToPm: false,
  });
  const claims = (name: string) => ({ uid: ids[name]!, gid: groupId, iat: 0, exp: 9_999_999_999 });

  async function addMember(name: string, telegramId: number, canDm: boolean, lang: string | null = 'en') {
    const user = await upsertUser(db.pool, tg(telegramId, name, lang));
    await upsertMember(db.pool, groupId, user.id);
    if (canDm) await setCanDm(db.pool, tg(telegramId, name, lang), true);
    members.set(CHAT_ID, telegramId, 'member');
    ids[name] = user.id;
  }

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.drop();
  });

  beforeEach(async () => {
    await db.pool.query('TRUNCATE users, groups, group_members, invites RESTART IDENTITY CASCADE');
    members = new FakeMembers();
    sender = new FakeSender();
    service = new InviteService({ pool: db.pool, members, sender, cooldownSec: COOLDOWN, maxPerPeriod: 3 });
    const { group } = await upsertGroup(db.pool, { telegramChatId: CHAT_ID, title: 'Friends', createdByTelegramId: 1 });
    groupId = group.id;
    publicId = group.publicId;
    await addMember('alex', 1, true);
    await addMember('bob', 2, true, 'ru');
    await addMember('carol', 3, true);
    await setCanDm(db.pool, tg(3, 'carol'), false); // a delivery to her failed before
    await addMember('dave', 4, true);
  });

  it('offers only members the bot can write to, never the caller', async () => {
    const res = await service.candidates(claims('alex'));
    expect(res.cooldownSec).toBe(COOLDOWN);
    expect(res.candidates.map((c) => c.firstName).sort()).toEqual(['bob', 'dave']);
  });

  it('sends a private message in the invitee language and starts the cooldown', async () => {
    const res = await service.invite(claims('alex'), ids.bob!);
    expect(res.waitSec).toBe(COOLDOWN);
    expect(sender.sent).toEqual([
      { toTelegramId: 2, language: 'ru', inviterName: 'alex', groupTitle: 'Friends', groupPublicId: publicId },
    ]);

    const list = (await service.candidates(claims('alex'))).candidates;
    const bob = list.find((c) => c.userId === ids.bob)!;
    expect(bob.waitSec).toBeGreaterThan(COOLDOWN - 5);
    expect(bob.waitSec).toBeLessThanOrEqual(COOLDOWN);
    // Invited people sink to the bottom of the list.
    expect(list.map((c) => c.userId)).toEqual([ids.dave, ids.bob]);
  });

  it('refuses a second invitation while the first is fresh, whoever sends it', async () => {
    await service.invite(claims('alex'), ids.bob!);
    const again = service.invite(claims('dave'), ids.bob!);
    await expect(again).rejects.toMatchObject({ code: 'already_invited' });
    await again.catch((e: InviteError) => expect(e.waitSec).toBeGreaterThan(0));
    expect(sender.sent).toHaveLength(1);
  });

  it('allows it again after the cooldown', async () => {
    await service.invite(claims('alex'), ids.bob!);
    await db.pool.query("UPDATE invites SET created_at = now() - interval '2 hours'");
    await service.invite(claims('alex'), ids.bob!);
    expect(sender.sent).toHaveLength(2);
  });

  it('lets two simultaneous taps through only once', async () => {
    const results = await Promise.allSettled([
      service.invite(claims('alex'), ids.bob!),
      service.invite(claims('alex'), ids.bob!),
      service.invite(claims('dave'), ids.bob!),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(sender.sent).toHaveLength(1);
  });

  it('rejects people who are not invitable', async () => {
    expect(await codeOf(service.invite(claims('alex'), ids.carol!))).toBe('bad_target'); // refused delivery before
    expect(await codeOf(service.invite(claims('alex'), ids.alex!))).toBe('bad_target'); // yourself
    expect(await codeOf(service.invite(claims('alex'), 9999))).toBe('bad_target'); // nobody
    await db.pool.query('UPDATE group_members SET is_active = false WHERE user_id = $1', [ids.dave]);
    expect(await codeOf(service.invite(claims('alex'), ids.dave!))).toBe('bad_target'); // left the group
    expect(sender.sent).toHaveLength(0);
  });

  it('does not invite into another group', async () => {
    const other = await upsertGroup(db.pool, { telegramChatId: -100777, title: 'Other', createdByTelegramId: 1 });
    await upsertMember(db.pool, other.group.id, ids.alex!);
    members.set(-100777, 1, 'member');
    const asOther = { uid: ids.alex!, gid: other.group.id, iat: 0, exp: 9_999_999_999 };
    expect(await codeOf(service.invite(asOther, ids.bob!))).toBe('bad_target'); // bob is not in that group
  });

  it('limits how many invitations one player sends per period', async () => {
    await addMember('erin', 5, true);
    await addMember('frank', 6, true);
    await service.invite(claims('alex'), ids.bob!);
    await service.invite(claims('alex'), ids.dave!);
    await service.invite(claims('alex'), ids.erin!);
    expect(await codeOf(service.invite(claims('alex'), ids.frank!))).toBe('invite_limit');
  });

  it('stops somebody who has left the Telegram group', async () => {
    members.set(CHAT_ID, 1, 'left');
    expect(await codeOf(service.invite(claims('alex'), ids.bob!))).toBe('not_a_member');
    expect(sender.sent).toHaveLength(0);
  });

  it('forgets a blocked user and keeps the cooldown free', async () => {
    sender.next = 'blocked';
    expect(await codeOf(service.invite(claims('alex'), ids.bob!))).toBe('cannot_message');
    const list = (await service.candidates(claims('alex'))).candidates;
    expect(list.map((c) => c.userId)).toEqual([ids.dave]); // bob is no longer offered (carol was refused before)
    const { rows } = await db.pool.query('SELECT count(*)::int AS n FROM invites');
    expect(rows[0].n).toBe(0);
  });

  it('gives the cooldown back when delivery fails for another reason', async () => {
    sender.next = new Error('network down');
    expect(await codeOf(service.invite(claims('alex'), ids.bob!))).toBe('send_failed');
    sender.next = 'sent';
    await service.invite(claims('alex'), ids.bob!);
    expect(sender.sent).toHaveLength(1);
  });

  it('assumes a new user is reachable, and takes the word of Telegram over an earlier refusal', async () => {
    const fresh = await upsertUser(db.pool, tg(50, 'newbie')); // allowsWriteToPm: false, never started the bot
    await upsertMember(db.pool, groupId, fresh.id);
    members.set(CHAT_ID, 50, 'member');
    expect((await service.candidates(claims('alex'))).candidates.map((c) => c.userId)).toContain(fresh.id);

    // Carol was refused before; opening the app with write access allowed brings her back.
    await upsertUser(db.pool, { ...tg(3, 'carol'), allowsWriteToPm: true });
    expect((await service.candidates(claims('alex'))).candidates.map((c) => c.userId)).toContain(ids.carol);
  });

  it('keeps a refusal when the user opens the Mini App without write access', async () => {
    await upsertUser(db.pool, tg(3, 'carol'));
    expect((await service.candidates(claims('alex'))).candidates.map((c) => c.userId)).not.toContain(ids.carol);
  });

  it('keeps can_dm when the user opens the Mini App again', async () => {
    await upsertUser(db.pool, tg(2, 'Bob', 'ru'));
    expect((await service.candidates(claims('alex'))).candidates.map((c) => c.userId)).toContain(ids.bob);
  });
});
