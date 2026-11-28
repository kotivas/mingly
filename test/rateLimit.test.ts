import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { AuthService } from '../src/auth/service.js';
import { LobbyHub } from '../src/lobby/hub.js';
import { buildServer } from '../src/server/app.js';
import { RateLimiter } from '../src/server/rateLimit.js';
import { soloGame } from './helpers/games.js';

describe('RateLimiter', () => {
  const rule = { max: 2, windowMs: 1000 };

  it('allows up to max requests per window, then says how long to wait', () => {
    let now = 0;
    const limiter = new RateLimiter(() => now);
    expect(limiter.check('a', rule)).toBe(0);
    expect(limiter.check('a', rule)).toBe(0);
    expect(limiter.check('a', rule)).toBe(1);
    now = 400;
    expect(limiter.check('a', rule)).toBe(1);
  });

  it('opens a new window after the old one ends, and counts keys separately', () => {
    let now = 0;
    const limiter = new RateLimiter(() => now);
    for (let i = 0; i < 3; i++) limiter.check('a', rule);
    expect(limiter.check('b', rule)).toBe(0);
    now = 1000;
    expect(limiter.check('a', rule)).toBe(0);
  });

  it('forgets expired windows on sweep', () => {
    let now = 0;
    const limiter = new RateLimiter(() => now);
    limiter.check('a', rule);
    limiter.check('b', rule);
    now = 500;
    limiter.sweep();
    expect(limiter.size).toBe(2);
    now = 1000;
    limiter.sweep();
    expect(limiter.size).toBe(0);
  });
});

describe('HTTP rate limits', () => {
  // The body is invalid on purpose: the limiter runs first, so no auth or database is needed.
  async function server(trustProxy: boolean | string) {
    return buildServer({
      auth: {} as AuthService,
      hub: new LobbyHub({ games: [soloGame()] }),
      publicDir: fileURLToPath(new URL('./fixtures/public/', import.meta.url)),
      trustProxy,
      rateLimits: { auth: { max: 2, windowMs: 60_000 } },
    });
  }
  const post = (app: Awaited<ReturnType<typeof server>>, ip?: string) =>
    app.inject({
      method: 'POST',
      url: '/api/auth',
      payload: {},
      headers: ip ? { 'x-forwarded-for': ip } : {},
    });

  it('answers 429 with Retry-After once a client exceeds the limit', async () => {
    const app = await server(false);
    expect((await post(app)).statusCode).toBe(400);
    expect((await post(app)).statusCode).toBe(400);
    const res = await post(app);
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({ error: 'rate_limited' });
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    await app.close();
  });

  it('does not limit /health', async () => {
    const app = await server(false);
    for (let i = 0; i < 100; i++) {
      expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    }
    await app.close();
  });

  it('with trustProxy, counts each forwarded client address separately', async () => {
    const app = await server('loopback');
    for (let i = 0; i < 3; i++) await post(app, '203.0.113.7');
    expect((await post(app, '203.0.113.7')).statusCode).toBe(429);
    expect((await post(app, '203.0.113.8')).statusCode).toBe(400);
    await app.close();
  });

  it('without trustProxy, ignores X-Forwarded-For so it cannot be used to dodge the limit', async () => {
    const app = await server(false);
    await post(app, '203.0.113.1');
    await post(app, '203.0.113.2');
    expect((await post(app, '203.0.113.3')).statusCode).toBe(429);
    await app.close();
  });
});
