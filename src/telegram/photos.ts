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
  /** How long a photo (or the fact that the group has none) is reused before Telegram is asked again. */
  ttlMs?: number;
  /** How long a failed attempt is remembered. Short, so a hiccup does not hide the photo for long. */
  errorTtlMs?: number;
  /** Told why a photo could not be loaded although the group may have one. */
  log?: (message: string) => void;
}

const MAX_BYTES = 512 * 1024;
const ALLOWED = new Set(['image/jpeg', 'image/png', 'image/webp']);

/** The type of an image from its first bytes; null if it is not a JPEG, PNG or WebP. */
export function sniffImageType(data: Buffer): string | null {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png';
  }
  if (data.length >= 12 && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

/**
 * The declared type when it is an allowed image type, otherwise the type found in the bytes: the
 * file server does not always say `image/jpeg` (it may answer `application/octet-stream`), and a
 * photo must not be dropped for that.
 */
function imageType(declared: string | null, data: Buffer): string | null {
  const type = (declared ?? '').split(';')[0]!.trim().toLowerCase();
  if (ALLOWED.has(type)) return type;
  return sniffImageType(data);
}

/**
 * Serves group photos through the server: the Telegram file URL contains the bot token,
 * so it must never reach the client. Results are cached in memory: a photo, or the fact that
 * the group has none, for `ttlMs`; a failure only for `errorTtlMs`.
 */
export function createGroupPhotos(deps: GroupPhotosDeps): GroupPhotos {
  const doFetch = deps.fetchImpl ?? fetch;
  const now = deps.nowMs ?? Date.now;
  const ttl = deps.ttlMs ?? 60 * 60 * 1000;
  const errorTtl = deps.errorTtlMs ?? 30 * 1000;
  const cache = new Map<string, { at: number; ttl: number; photo: GroupPhoto | null }>();
  const inflight = new Map<string, Promise<GroupPhoto | null>>();

  /** Null when the room is unknown or the group has no photo; throws when loading fails. */
  async function load(publicId: string): Promise<GroupPhoto | null> {
    const group = await findGroupByPublicId(deps.pool, publicId);
    if (!group) return null;
    const chat = await deps.api.getChat(group.telegramChatId);
    if (!chat.photo) return null;
    const file = await deps.api.getFile(chat.photo.small_file_id);
    if (!file.file_path) throw new Error('Telegram gave no file_path for the chat photo');
    const res = await doFetch(`https://api.telegram.org/file/bot${deps.botToken}/${file.file_path}`);
    if (!res.ok) throw new Error(`the photo download answered ${res.status}`);
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length === 0 || data.length > MAX_BYTES) throw new Error(`the photo has an unexpected size: ${data.length} bytes`);
    const type = imageType(res.headers.get('content-type'), data);
    if (!type) throw new Error(`the download is not an image (content-type ${res.headers.get('content-type') ?? 'missing'})`);
    return { type, data };
  }

  function report(publicId: string, err: unknown): void {
    if (!deps.log) return;
    const reason = err instanceof Error ? err.message : String(err);
    // The bot token must never end up in a log.
    deps.log(`group photo ${publicId}: ${reason.split(deps.botToken).join('<token>')}`);
  }

  return {
    async get(publicId) {
      const hit = cache.get(publicId);
      if (hit && now() - hit.at < hit.ttl) return hit.photo;
      let pending = inflight.get(publicId);
      if (!pending) {
        pending = load(publicId)
          .then((photo) => {
            cache.set(publicId, { at: now(), ttl, photo });
            return photo;
          })
          .catch((err) => {
            report(publicId, err);
            cache.set(publicId, { at: now(), ttl: errorTtl, photo: null });
            return null;
          })
          .finally(() => inflight.delete(publicId));
        inflight.set(publicId, pending);
      }
      return pending;
    },
  };
}
