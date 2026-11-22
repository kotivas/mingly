import type { Bot } from 'grammy';
import type { Update, UserFromGetMe } from 'grammy/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createBot, roomUrl } from '../src/bot/index.js';
import { MSG } from '../src/bot/messages.js';
import { findGroupByChatId } from '../src/db/repo.js';
import { FakeMembers } from './helpers/fakes.js';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from './helpers/db.js';

const BOT_ID = 777;
const CHAT = -1001111111111;
const ADMIN = 10;
const USER = 11;
const OWNER = 99;
let activeGames = 0;

const botInfo = {
  id: BOT_ID,
  is_bot: true,
  first_name: 'Mingly',
  username: 'MinglyApp',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
} as unknown as UserFromGetMe;

interface ApiCall {
  method: string;
  payload: any;
}

describe.skipIf(!TEST_DATABASE_URL)('bot (postgres)', () => {
  let db: TestDb;
  let members: FakeMembers;
  let bot: Bot;
  let calls: ApiCall[];
  let updateId = 1;

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.drop();
  });

  beforeEach(async () => {
    await db.pool.query('TRUNCATE users, groups, group_members RESTART IDENTITY CASCADE');
    members = new FakeMembers()
      .set(CHAT, ADMIN, 'administrator')
      .set(CHAT, USER, 'member')
      .set(CHAT, BOT_ID, 'administrator');
    calls = [];
    activeGames = 0;
    bot = createBot({
      token: '123456:TEST-TOKEN',
      miniAppShortName: 'play',
      pool: db.pool,
      members,
      adminTelegramId: OWNER,
      activeGames: () => activeGames,
      botInfo,
    });
    // Intercept every outgoing Telegram API call.
    bot.api.config.use(async (_prev, method, payload) => {
      calls.push({ method, payload });
      return { ok: true, result: { message_id: 1, date: 0, chat: { id: 1, type: 'private' } } } as any;
    });
  });

  function command(opts: {
    from: number;
    chatId?: number;
    type?: 'group' | 'supergroup' | 'private';
    text?: string;
    anonymous?: boolean;
  }): Update {
    const chatId = opts.chatId ?? CHAT;
    const text = opts.text ?? '/room';
    const chat = { id: chatId, type: opts.type ?? 'supergroup', title: 'Friends' };
    return {
      update_id: updateId++,
      message: {
        message_id: 1,
        date: 0,
        chat,
        from: opts.anonymous
          ? { id: 1087968824, is_bot: true, first_name: 'Group', username: 'GroupAnonymousBot' }
          : { id: opts.from, is_bot: false, first_name: 'P' },
        ...(opts.anonymous ? { sender_chat: chat } : {}),
        text,
        entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0]!.length }],
      },
    } as unknown as Update;
  }

  const sent = () => calls.filter((c) => c.method === 'sendMessage');
  const buttonUrl = (c: ApiCall) => c.payload.reply_markup.inline_keyboard[0][0].url as string;

  it('admin /room creates the room and replies with a Mini App direct link', async () => {
    await bot.handleUpdate(command({ from: ADMIN }));

    const group = await findGroupByChatId(db.pool, CHAT);
    expect(group).not.toBeNull();
    expect(group!.title).toBe('Friends');

    expect(sent()).toHaveLength(1);
    const msg = sent()[0]!;
    expect(msg.payload.text).toBe(MSG.roomCreated);
    expect(buttonUrl(msg)).toBe(roomUrl('MinglyApp', 'play', group!.publicId));
    expect(buttonUrl(msg)).toMatch(/^https:\/\/t\.me\/MinglyApp\/play\?startapp=[A-Za-z0-9_-]{12}&mode=fullscreen$/);
  });

  it('repeated /room does not duplicate the room and keeps the same link', async () => {
    await bot.handleUpdate(command({ from: ADMIN }));
    await bot.handleUpdate(command({ from: ADMIN }));
    await bot.handleUpdate(command({ from: USER }));

    expect((await db.pool.query('SELECT 1 FROM groups')).rowCount).toBe(1);
    const urls = sent().map(buttonUrl);
    expect(new Set(urls).size).toBe(1);
    expect(sent()[1]!.payload.text).toBe(MSG.roomExists);
    expect(sent()[2]!.payload.text).toBe(MSG.roomExists);
  });

  it('non-admin cannot create a room', async () => {
    await bot.handleUpdate(command({ from: USER }));
    expect(await findGroupByChatId(db.pool, CHAT)).toBeNull();
    expect(sent()[0]!.payload.text).toBe(MSG.adminOnly);
    expect(sent()[0]!.payload.reply_markup).toBeUndefined();
  });

  it('anonymous admin can create a room', async () => {
    await bot.handleUpdate(command({ from: 0, anonymous: true }));
    expect(await findGroupByChatId(db.pool, CHAT)).not.toBeNull();
  });

  it('works through the /room@bot form', async () => {
    await bot.handleUpdate(command({ from: ADMIN, text: '/room@MinglyApp' }));
    expect((await db.pool.query('SELECT 1 FROM groups')).rowCount).toBe(1);
    expect(sent()).toHaveLength(1);
  });

  it('ignores /start in a group, where /room is the command', async () => {
    await bot.handleUpdate(command({ from: ADMIN, text: '/start' }));
    expect(await findGroupByChatId(db.pool, CHAT)).toBeNull();
    expect(sent()).toHaveLength(0);
  });

  it('in a private chat explains how to use the bot and offers an add-to-group link', async () => {
    await bot.handleUpdate(command({ from: USER, chatId: USER, type: 'private', text: '/start' }));
    expect((await db.pool.query('SELECT 1 FROM groups')).rowCount).toBe(0);
    expect(sent()[0]!.payload.text).toBe(MSG.privateHint);
    expect(buttonUrl(sent()[0]!)).toBe('https://t.me/MinglyApp?startgroup=true');
  });

  it('keeps the room when the group is upgraded to a supergroup', async () => {
    await bot.handleUpdate(command({ from: ADMIN, type: 'group' }));
    const before = await findGroupByChatId(db.pool, CHAT);

    const newId = -1003333333333;
    await bot.handleUpdate({
      update_id: updateId++,
      message: {
        message_id: 2,
        date: 0,
        chat: { id: CHAT, type: 'group', title: 'Friends' },
        migrate_to_chat_id: newId,
      },
    } as unknown as Update);

    expect(await findGroupByChatId(db.pool, CHAT)).toBeNull();
    const after = await findGroupByChatId(db.pool, newId);
    expect(after?.publicId).toBe(before!.publicId);
  });

  it('tracks title changes', async () => {
    await bot.handleUpdate(command({ from: ADMIN }));
    await bot.handleUpdate({
      update_id: updateId++,
      message: {
        message_id: 3,
        date: 0,
        chat: { id: CHAT, type: 'supergroup', title: 'Renamed' },
        new_chat_title: 'Renamed',
      },
    } as unknown as Update);
    expect((await findGroupByChatId(db.pool, CHAT))!.title).toBe('Renamed');
  });

  it('greets when added to a group, and stays quiet otherwise', async () => {
    const memberUpdate = (before: string, after: string, type = 'supergroup') =>
      ({
        update_id: updateId++,
        my_chat_member: {
          chat: { id: CHAT, type, title: 'Friends' },
          from: { id: ADMIN, is_bot: false, first_name: 'A' },
          date: 0,
          old_chat_member: { status: before, user: { id: BOT_ID, is_bot: true, first_name: 'M' } },
          new_chat_member: { status: after, user: { id: BOT_ID, is_bot: true, first_name: 'M' } },
        },
      }) as unknown as Update;

    await bot.handleUpdate(memberUpdate('left', 'member'));
    expect(sent()).toHaveLength(1);
    expect(sent()[0]!.payload.text).toBe(MSG.addedToGroup);

    await bot.handleUpdate(memberUpdate('member', 'administrator'));
    await bot.handleUpdate(memberUpdate('member', 'left'));
    await bot.handleUpdate(memberUpdate('left', 'member', 'channel'));
    expect(sent()).toHaveLength(1);
  });

  describe('/stats', () => {
    const stats = (from: number, type: 'private' | 'supergroup' = 'private') =>
      command({ from, chatId: type === 'private' ? from : CHAT, type, text: '/stats' });

    it('replies to the admin in a private chat with users, groups and active games', async () => {
      await db.pool.query(
        `INSERT INTO users (telegram_id, first_name) VALUES (1, 'A'), (2, 'B'), (3, 'C')`,
      );
      await db.pool.query(
        `INSERT INTO groups (public_id, telegram_chat_id, title) VALUES ('g1', -1, 'G1'), ('g2', -2, 'G2')`,
      );
      activeGames = 4;

      await bot.handleUpdate(stats(OWNER));

      expect(sent()).toHaveLength(1);
      expect(sent()[0]!.payload.text).toBe(MSG.stats({ users: 3, groups: 2, activeGames: 4 }));
    });

    it('ignores everyone except the admin', async () => {
      await bot.handleUpdate(stats(USER));
      await bot.handleUpdate(stats(ADMIN)); // a group admin is not the bot admin
      expect(sent()).toHaveLength(0);
    });

    it('ignores the admin in a group chat', async () => {
      await bot.handleUpdate(stats(OWNER, 'supergroup'));
      expect(sent()).toHaveLength(0);
    });
  });
  describe('private-message access (invitations)', () => {
    const canDm = async (id: number) =>
      (await db.pool.query('SELECT can_dm FROM users WHERE telegram_id = $1', [id])).rows[0]?.can_dm;

    const privateStatus = (id: number, status: 'member' | 'kicked'): Update =>
      ({
        update_id: updateId++,
        my_chat_member: {
          chat: { id, type: 'private', first_name: 'P' },
          from: { id, is_bot: false, first_name: 'P', language_code: 'ru' },
          date: 0,
          old_chat_member: { status: status === 'member' ? 'kicked' : 'member', user: { id: BOT_ID, is_bot: true, first_name: 'Mingly' } },
          new_chat_member: { status, user: { id: BOT_ID, is_bot: true, first_name: 'Mingly' } },
        },
      }) as unknown as Update;

    it('Start in a private chat lets the bot write to the user', async () => {
      await bot.handleUpdate(command({ from: USER, chatId: USER, type: 'private', text: '/start' }));
      expect(await canDm(USER)).toBe(true);
    });

    it('a group command does not', async () => {
      await bot.handleUpdate(command({ from: USER }));
      expect(await canDm(USER)).toBeUndefined();
    });

    it('blocking the bot withdraws it, unblocking restores it', async () => {
      await bot.handleUpdate(privateStatus(USER, 'member'));
      expect(await canDm(USER)).toBe(true);
      await bot.handleUpdate(privateStatus(USER, 'kicked'));
      expect(await canDm(USER)).toBe(false);
      await bot.handleUpdate(privateStatus(USER, 'member'));
      expect(await canDm(USER)).toBe(true);
    });

    it('allowing messages from the Mini App lets the bot write to the user', async () => {
      await bot.handleUpdate({
        update_id: updateId++,
        message: {
          message_id: 1,
          date: 0,
          chat: { id: USER, type: 'private', first_name: 'P' },
          from: { id: USER, is_bot: false, first_name: 'P' },
          write_access_allowed: { from_request: true },
        },
      } as unknown as Update);
      expect(await canDm(USER)).toBe(true);
    });
  });
});
