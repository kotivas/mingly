export interface Config {
  botToken: string;
  miniAppShortName: string;
  databaseUrl: string;
  sessionSecret: string;
  sessionTtlSec: number;
  initDataMaxAgeSec: number;
  port: number;
  /** Interface to listen on; use 127.0.0.1 behind a reverse proxy. */
  host: string;
  /**
   * Telegram chat id of the test group (TEST_GROUP_ID), or null. That group is also offered the games
   * whose availability is `test`.
   */
  testGroupChatId: number | null;
  /** Telegram user id allowed to use /stats in a private chat with the bot (ADMIN_ID), or null = disabled. */
  adminTelegramId: number | null;
  /**
   * Peers whose X-Forwarded-For is trusted (TRUST_PROXY): 'loopback' by default, which fits Caddy on the
   * same host; an address or CIDR list for another proxy; false when the server faces clients directly.
   */
  trustProxy: boolean | string;
  /** Seconds before the same person can be invited to the same group again (INVITE_COOLDOWN_SEC). */
  inviteCooldownSec: number;
  /** Invitations one player may send per cooldown period (INVITE_MAX_PER_PERIOD). */
  inviteMaxPerPeriod: number;
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error(`Missing required env var: ${key}`);
  return value;
}

function positiveInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Env var ${key} must be a positive integer`);
  }
  return value;
}

/** A Telegram chat id: a non-zero integer, negative for groups, e.g. -1001234567890. */
function optionalChatId(env: NodeJS.ProcessEnv, key: string): number | null {
  const raw = env[key]?.trim();
  if (!raw) return null;
  const value = Number(raw);
  if (!/^-?\d+$/.test(raw) || !Number.isSafeInteger(value) || value === 0) {
    throw new Error(`Env var ${key} must be a Telegram chat id, e.g. -1001234567890`);
  }
  return value;
}

/** A Telegram user id: a positive integer. */
function optionalUserId(env: NodeJS.ProcessEnv, key: string): number | null {
  const raw = env[key]?.trim();
  if (!raw) return null;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value === 0) {
    throw new Error(`Env var ${key} must be a Telegram user id, e.g. 123456789`);
  }
  return value;
}

function trustProxy(env: NodeJS.ProcessEnv): boolean | string {
  const raw = env.TRUST_PROXY?.trim();
  if (!raw) return 'loopback';
  if (raw === 'false') return false;
  // 'true' would believe X-Forwarded-For from anyone, which lets a client pick its own address.
  if (raw === 'true') throw new Error("Env var TRUST_PROXY must be 'false', 'loopback' or proxy addresses, not 'true'");
  return raw;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const miniAppShortName = required(env, 'MINI_APP_SHORT_NAME');
  if (!/^[A-Za-z0-9_]{3,}$/.test(miniAppShortName)) {
    throw new Error('MINI_APP_SHORT_NAME must contain only letters, digits and underscores');
  }

  const sessionSecret = required(env, 'SESSION_SECRET');
  if (sessionSecret.length < 32) {
    throw new Error('SESSION_SECRET must be at least 32 characters');
  }

  return {
    botToken: required(env, 'BOT_TOKEN'),
    miniAppShortName,
    databaseUrl: required(env, 'DATABASE_URL'),
    sessionSecret,
    sessionTtlSec: positiveInt(env, 'SESSION_TTL_SEC', 6 * 60 * 60),
    initDataMaxAgeSec: positiveInt(env, 'INIT_DATA_MAX_AGE_SEC', 24 * 60 * 60),
    port: positiveInt(env, 'PORT', 3000),
    host: env.HOST?.trim() || '0.0.0.0',
    testGroupChatId: optionalChatId(env, 'TEST_GROUP_ID'),
    adminTelegramId: optionalUserId(env, 'ADMIN_ID'),
    trustProxy: trustProxy(env),
    inviteCooldownSec: positiveInt(env, 'INVITE_COOLDOWN_SEC', 2 * 60),
    inviteMaxPerPeriod: positiveInt(env, 'INVITE_MAX_PER_PERIOD', 10),
  };
}
