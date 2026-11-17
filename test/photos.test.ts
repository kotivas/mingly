import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { upsertGroup } from '../src/db/repo.js';
import { createGroupPhotos } from '../src/telegram/photos.js';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from './helpers/db.js';

const CHAT = -1007777777777;
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

describe.skipIf(!TEST_DATABASE_URL)('group photos (postgres)', () => {
  let db: TestDb;
  let publicId: string;
  let calls: { chat: number; file: number; download: string[] };
  let hasPhoto: boolean;
  let reply: () => Response;
  let clock: number;

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.drop();
  });

  beforeEach(async () => {
    await db.pool.query('TRUNCATE users, groups, group_members RESTART IDENTITY CASCADE');
    publicId = (await upsertGroup(db.pool, { telegramChatId: CHAT, title: 'G', createdByTelegramId: 1 })).group.publicId;
    calls = { chat: 0, file: 0, download: [] };
    hasPhoto = true;
    clock = 0;
    reply = () => new Response(JPEG, { headers: { 'content-type': 'image/jpeg' } });
  });

  const make = () =>
    createGroupPhotos({
      pool: db.pool,
      botToken: 'TOKEN',
      nowMs: () => clock,
      ttlMs: 1000,
      api: {
        getChat: async (id) => {
          expect(id).toBe(CHAT);
          calls.chat++;
          return hasPhoto ? { photo: { small_file_id: 'f1' } } : {};
        },
        getFile: async () => {
          calls.file++;
          return { file_path: 'photos/a.jpg' };
        },
      },
      fetchImpl: async (url) => {
        calls.download.push(String(url));
        return reply();
      },
    });

  it('downloads the chat photo through the bot and caches it', async () => {
    const photos = make();
    const a = await photos.get(publicId);
    expect(a?.type).toBe('image/jpeg');
    expect(a?.data.equals(JPEG)).toBe(true);
    await photos.get(publicId);
    expect(calls).toEqual({ chat: 1, file: 1, download: ['https://api.telegram.org/file/botTOKEN/photos/a.jpg'] });
    clock = 1500;
    await photos.get(publicId);
    expect(calls.chat).toBe(2);
  });

  it('shares one lookup between concurrent requests', async () => {
    const photos = make();
    await Promise.all([photos.get(publicId), photos.get(publicId), photos.get(publicId)]);
    expect(calls.chat).toBe(1);
  });

  it('returns null for unknown rooms, groups without a photo, bad types and oversized files', async () => {
    const photos = make();
    expect(await photos.get('doesNotExist1')).toBeNull();
    expect(calls.chat).toBe(0);

    hasPhoto = false;
    expect(await photos.get(publicId)).toBeNull();

    hasPhoto = true;
    clock = 5000;
    reply = () => new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } });
    expect(await photos.get(publicId)).toBeNull();

    clock = 10_000;
    reply = () => new Response(Buffer.alloc(600 * 1024), { headers: { 'content-type': 'image/jpeg' } });
    expect(await photos.get(publicId)).toBeNull();
  });

  it('treats Telegram errors as "no photo"', async () => {
    const photos = createGroupPhotos({
      pool: db.pool,
      botToken: 'T',
      api: { getChat: async () => Promise.reject(new Error('chat not found')), getFile: async () => ({}) },
    });
    expect(await photos.get(publicId)).toBeNull();
  });
});
