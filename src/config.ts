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
  };
}
