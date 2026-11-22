import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const base = {
  BOT_TOKEN: '123:abc',
  MINI_APP_SHORT_NAME: 'play',
  DATABASE_URL: 'postgres://localhost/mingly',
  SESSION_SECRET: 's'.repeat(32),
};

describe('loadConfig', () => {
  it('uses defaults for optional settings', () => {
    const c = loadConfig(base);
    expect(c.port).toBe(3000);
    expect(c.host).toBe('0.0.0.0');
    expect(c.adminTelegramId).toBeNull();
  });

  it('has two minutes of invite cooldown by default and validates the settings', () => {
    expect(loadConfig(base)).toMatchObject({ inviteCooldownSec: 120, inviteMaxPerPeriod: 10 });
    expect(loadConfig({ ...base, INVITE_COOLDOWN_SEC: '600' }).inviteCooldownSec).toBe(600);
    expect(() => loadConfig({ ...base, INVITE_COOLDOWN_SEC: '0' })).toThrow(/INVITE_COOLDOWN_SEC/);
  });

  it('trusts only loopback proxies unless told otherwise', () => {
    expect(loadConfig(base).trustProxy).toBe('loopback');
    expect(loadConfig({ ...base, TRUST_PROXY: 'false' }).trustProxy).toBe(false);
    expect(loadConfig({ ...base, TRUST_PROXY: '10.0.0.0/8' }).trustProxy).toBe('10.0.0.0/8');
    expect(() => loadConfig({ ...base, TRUST_PROXY: 'true' })).toThrow(/TRUST_PROXY/);
  });

  it('reads and validates ADMIN_ID', () => {
    expect(loadConfig({ ...base, ADMIN_ID: ' 123456789 ' }).adminTelegramId).toBe(123456789);
    expect(() => loadConfig({ ...base, ADMIN_ID: 'abc' })).toThrow(/ADMIN_ID/);
    expect(() => loadConfig({ ...base, ADMIN_ID: '-100123' })).toThrow(/ADMIN_ID/);
  });

  it('reads host and port from the environment', () => {
    const c = loadConfig({ ...base, HOST: '127.0.0.1', PORT: '8080' });
    expect(c).toMatchObject({ host: '127.0.0.1', port: 8080 });
  });

  it('rejects missing or weak required values', () => {
    expect(() => loadConfig({ ...base, BOT_TOKEN: '' })).toThrow(/BOT_TOKEN/);
    expect(() => loadConfig({ ...base, SESSION_SECRET: 'short' })).toThrow(/32/);
    expect(() => loadConfig({ ...base, PORT: '0' })).toThrow(/PORT/);
  });
});
