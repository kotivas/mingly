import { createHmac, timingSafeEqual } from 'node:crypto';

export interface TelegramUser {
  id: number;
  firstName: string;
  lastName: string | null;
  username: string | null;
  languageCode: string | null;
  photoUrl: string | null;
  /** Telegram says the bot may write to this user in private (Start pressed or access granted). */
  allowsWriteToPm: boolean;
}

export interface InitData {
  user: TelegramUser;
  /** Unix seconds. */
  authDate: number;
  startParam: string | null;
  chatType: string | null;
  chatInstance: string | null;
}

export type InitDataErrorCode = 'malformed' | 'bad_hash' | 'expired' | 'from_future' | 'bad_user';

export class InitDataError extends Error {
  constructor(readonly code: InitDataErrorCode) {
    super(`Invalid initData: ${code}`);
    this.name = 'InitDataError';
  }
}

const MAX_RAW_LENGTH = 8192;
const HASH_RE = /^[0-9a-f]{64}$/;
const CLOCK_SKEW_SEC = 60;

export interface ValidateOptions {
  maxAgeSec: number;
  /** Override the clock (unix seconds), for tests. */
  nowSec?: number;
}

/**
 * Verify Telegram Mini App initData (HMAC-SHA256 with a key derived from the bot token)
 * and return its parsed contents. Throws InitDataError on any problem.
 * https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 */
export function validateInitData(raw: string, botToken: string, opts: ValidateOptions): InitData {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_RAW_LENGTH) {
    throw new InitDataError('malformed');
  }

  const entries = [...new URLSearchParams(raw).entries()];
  const keys = new Set(entries.map(([k]) => k));
  if (keys.size !== entries.length) throw new InitDataError('malformed'); // duplicate keys

  const hash = entries.find(([k]) => k === 'hash')?.[1];
  if (!hash) throw new InitDataError('malformed');
  if (!HASH_RE.test(hash)) throw new InitDataError('bad_hash');

  const dataCheckString = entries
    .filter(([k]) => k !== 'hash')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const secretKey = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expected = createHmac('sha256', secretKey).update(dataCheckString).digest();
  if (!timingSafeEqual(expected, Buffer.from(hash, 'hex'))) throw new InitDataError('bad_hash');

  // Signature is valid from here on, so fields below are authentic.
  const fields = new Map(entries);

  const authDate = Number(fields.get('auth_date'));
  if (!Number.isSafeInteger(authDate) || authDate <= 0) throw new InitDataError('malformed');
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  if (authDate - nowSec > CLOCK_SKEW_SEC) throw new InitDataError('from_future');
  if (nowSec - authDate > opts.maxAgeSec) throw new InitDataError('expired');

  return {
    user: parseUser(fields.get('user')),
    authDate,
    startParam: fields.get('start_param') ?? null,
    chatType: fields.get('chat_type') ?? null,
    chatInstance: fields.get('chat_instance') ?? null,
  };
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseUser(json: string | undefined): TelegramUser {
  if (!json) throw new InitDataError('bad_user');
  let u: Record<string, unknown> | null;
  try {
    u = JSON.parse(json) as Record<string, unknown> | null;
  } catch {
    throw new InitDataError('bad_user');
  }
  if (typeof u !== 'object' || u === null) throw new InitDataError('bad_user');
  const id = u.id;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) throw new InitDataError('bad_user');
  if (typeof u.first_name !== 'string' || u.first_name.length === 0) {
    throw new InitDataError('bad_user');
  }
  return {
    id,
    firstName: u.first_name,
    lastName: optionalString(u.last_name),
    username: optionalString(u.username),
    languageCode: optionalString(u.language_code),
    photoUrl: optionalString(u.photo_url),
    allowsWriteToPm: u.allows_write_to_pm === true,
  };
}
