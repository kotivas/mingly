import type { Pool } from 'pg';
import { findGroupByPublicId } from '../db/repo.js';

export interface GroupPhoto {
  type: string;
  data: Buffer;
}

export interface GroupPhotos {
  /** The group's chat photo, or null when the group has none or Telegram cannot provide it. */
  get(publicId: string): Promise<GroupPhoto | null>;
}

export interface TelegramFiles {
  getChat(chatId: number): Promise<{ photo?: { small_file_id: string } }>;
  getFile(fileId: string): Promise<{ file_path?: string }>;
}

export interface GroupPhotosDeps {
  pool: Pool;
  api: TelegramFiles;
  botToken: string;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  /** How long a photo (or the lack of one) is reused before Telegram is asked again. */
  ttlMs?: number;
}

const MAX_BYTES = 512 * 1024;
const ALLOWED = new Set(['image/jpeg', 'image/png', 'image/webp']);

/**
 * Serves group photos through the server: the Telegram file URL contains the bot token,
 * so it must never reach the client. Results, including misses, are cached in memory.
 */
export function createGroupPhotos(deps: GroupPhotosDeps): GroupPhotos {
  const doFetch = deps.fetchImpl ?? fetch;
  const now = deps.nowMs ?? Date.now;
  const ttl = deps.ttlMs ?? 60 * 60 * 1000;
  const cache = new Map<string, { at: number; photo: GroupPhoto | null }>();
  const inflight = new Map<string, Promise<GroupPhoto | null>>();

  async function load(publicId: string): Promise<GroupPhoto | null> {
    const group = await findGroupByPublicId(deps.pool, publicId);
    if (!group) return null;
    const chat = await deps.api.getChat(group.telegramChatId);
    if (!chat.photo) return null;
    const file = await deps.api.getFile(chat.photo.small_file_id);
    if (!file.file_path) return null;
    const res = await doFetch(`https://api.telegram.org/file/bot${deps.botToken}/${file.file_path}`);
    if (!res.ok) return null;
    const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim();
    if (!ALLOWED.has(type)) return null;
    const data = Buffer.from(await res.arrayBuffer());
    return data.length > 0 && data.length <= MAX_BYTES ? { type, data } : null;
  }

  return {
    async get(publicId) {
      const hit = cache.get(publicId);
      if (hit && now() - hit.at < ttl) return hit.photo;
      let pending = inflight.get(publicId);
      if (!pending) {
        pending = load(publicId)
          .catch(() => null)
          .then((photo) => {
            cache.set(publicId, { at: now(), photo });
            return photo;
          })
          .finally(() => inflight.delete(publicId));
        inflight.set(publicId, pending);
      }
      return pending;
    },
  };
}
