import { existsSync } from 'node:fs';
import type { GroupPhotos } from '../telegram/photos.js';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { AuthError, type AuthService } from '../auth/service.js';
import type { LobbyHub } from '../lobby/hub.js';
import type { MatchPort } from '../match/runner.js';
import { CosmeticsError, type CosmeticsService } from '../cosmetics/service.js';
import { InviteError, type InviteService } from '../invites/service.js';
import { RateLimiter, type RateLimitRule } from './rateLimit.js';
import { registerLobbySocket, type LobbySocketOptions } from './ws.js';

/**
 * Per-client-address limits of the HTTP API, per minute. Generous on purpose: many players share one
 * address behind a mobile carrier's NAT, and the client calls /api/group-photo once per group.
 */
export type RateLimitName = 'auth' | 'hub' | 'me' | 'photo' | 'invite' | 'cosmetics';

export const DEFAULT_RATE_LIMITS: Record<RateLimitName, RateLimitRule> = {
  auth: { max: 30, windowMs: 60_000 },
  hub: { max: 30, windowMs: 60_000 },
  me: { max: 60, windowMs: 60_000 },
  photo: { max: 120, windowMs: 60_000 },
  invite: { max: 30, windowMs: 60_000 },
  cosmetics: { max: 60, windowMs: 60_000 },
};

export interface ServerDeps {
  auth: AuthService;
  hub: LobbyHub;
  matches?: MatchPort;
  groupPhotos?: GroupPhotos;
  /** Invitations to the room; without it the /api/invite routes do not exist. */
  invites?: InviteService;
  /** The shop of cosmetics (platform owner only for now); without it the /api/cosmetics routes do not exist. */
  cosmetics?: CosmeticsService;
  publicDir: string;
  logger?: boolean;
  /**
   * Which peers' X-Forwarded-For header to believe (Fastify's `trustProxy`). Behind a reverse proxy on
   * the same host use 'loopback', otherwise every request appears to come from 127.0.0.1 and the
   * per-address limits below lump all players together. Never `true`: any client could then spoof it.
   */
  trustProxy?: boolean | string;
  /** Overrides for the HTTP rate limits (tests). */
  rateLimits?: Partial<Record<RateLimitName, RateLimitRule>>;
  /** Overrides for WebSocket timings (tests). */
  socket?: Pick<LobbySocketOptions, 'helloTimeoutMs' | 'heartbeatMs' | 'maxMessagesPerSec'>;
}

function bearerToken(header: string | undefined): string {
  const match = /^Bearer (.+)$/.exec(header ?? '');
  if (!match) throw new AuthError('invalid_session');
  return match[1]!;
}

export async function buildServer(deps: ServerDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: deps.logger ?? false,
    trustProxy: deps.trustProxy ?? false,
    bodyLimit: 16 * 1024,
    // Strict validation: no type coercion and no silently dropped extra fields.
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });

  const limiter = new RateLimiter();
  const sweeper = setInterval(() => limiter.sweep(), 60_000);
  sweeper.unref();
  app.addHook('onClose', async () => clearInterval(sweeper));

  const rules = { ...DEFAULT_RATE_LIMITS, ...deps.rateLimits };
  /** An onRequest hook, so a flood is refused before the body is parsed or any query runs. */
  const limit =
    (name: RateLimitName) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      const wait = limiter.check(`${name}:${req.ip}`, rules[name]);
      if (wait === 0) return;
      return reply.code(429).header('retry-after', String(wait)).send({ error: 'rate_limited' });
    };

  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof AuthError) return reply.code(err.status).send({ error: err.code });
    if (err instanceof CosmeticsError) return reply.code(err.status).send({ error: err.code });
    if (err instanceof InviteError) {
      return reply.code(err.status).send({ error: err.code, ...(err.waitSec ? { waitSec: err.waitSec } : {}) });
    }
    if (err.validation) return reply.code(400).send({ error: 'bad_request' });
    req.log.error(err);
    return reply.code(500).send({ error: 'internal' });
  });

  app.get('/health', async () => ({ ok: true }));

  app.post<{ Body: { initData: string; room?: string } }>(
    '/api/auth',
    {
      onRequest: limit('auth'),
      schema: {
        body: {
          type: 'object',
          required: ['initData'],
          additionalProperties: false,
          properties: {
            initData: { type: 'string', minLength: 1, maxLength: 8192 },
            room: { type: 'string', minLength: 1, maxLength: 64 },
          },
        },
      },
    },
    async (req) => deps.auth.authenticate(req.body.initData, req.body.room),
  );

  // Group avatar. The room id is not secret to group members, and the photo is public chat data.
  app.get<{ Params: { publicId: string } }>(
    '/api/group-photo/:publicId',
    { onRequest: limit('photo'), schema: { params: { type: 'object', properties: { publicId: { type: 'string', pattern: '^[A-Za-z0-9_-]{6,64}$' } } } } },
    async (req, reply) => {
      const photo = await deps.groupPhotos?.get(req.params.publicId);
      // 204 rather than 404: a group without a photo is normal and should not log a browser error.
      // Short cache: a photo that appears (or a hiccup that passes) should show up soon.
      if (!photo) return reply.code(204).header('cache-control', 'private, max-age=60').send();
      return reply
        .header('content-type', photo.type)
        .header('cache-control', 'private, max-age=3600')
        .header('x-content-type-options', 'nosniff')
        .send(photo.data);
    },
  );

  app.post<{ Body: { initData: string } }>(
    '/api/hub',
    {
      onRequest: limit('hub'),
      schema: {
        body: {
          type: 'object',
          required: ['initData'],
          additionalProperties: false,
          properties: { initData: { type: 'string', minLength: 1, maxLength: 8192 } },
        },
      },
    },
    async (req) => deps.auth.hub(req.body.initData),
  );

  if (deps.cosmetics) {
    const shop = deps.cosmetics;
    const initDataSchema = { type: 'string', minLength: 1, maxLength: 8192 } as const;

    app.post<{ Body: { initData: string } }>(
      '/api/cosmetics',
      {
        onRequest: limit('cosmetics'),
        schema: { body: { type: 'object', required: ['initData'], additionalProperties: false, properties: { initData: initDataSchema } } },
      },
      async (req) => shop.view(deps.auth.requireOwner(req.body.initData)),
    );

    app.post<{ Body: { initData: string; id: string } }>(
      '/api/cosmetics/buy',
      {
        onRequest: limit('cosmetics'),
        schema: {
          body: {
            type: 'object',
            required: ['initData', 'id'],
            additionalProperties: false,
            properties: { initData: initDataSchema, id: { type: 'string', minLength: 1, maxLength: 64 } },
          },
        },
      },
      async (req) => shop.buy(deps.auth.requireOwner(req.body.initData), req.body.id),
    );

    // `id` is the item to wear; null takes the slot's item off.
    app.post<{ Body: { initData: string; slot: 'nameplate'; id: string | null } }>(
      '/api/cosmetics/equip',
      {
        onRequest: limit('cosmetics'),
        schema: {
          body: {
            type: 'object',
            required: ['initData', 'slot', 'id'],
            additionalProperties: false,
            properties: {
              initData: initDataSchema,
              slot: { type: 'string', enum: ['nameplate'] },
              id: { type: ['string', 'null'], minLength: 1, maxLength: 64 },
            },
          },
        },
      },
      async (req) => shop.equip(deps.auth.requireOwner(req.body.initData), req.body.slot, req.body.id),
    );
  }

  app.get('/api/me', { onRequest: limit('me') }, async (req) => {
    const claims = deps.auth.verifyToken(bearerToken(req.headers.authorization));
    return deps.auth.profile(claims);
  });

  app.get('/api/leaderboard', { onRequest: limit('me') }, async (req) => {
    const claims = deps.auth.verifyToken(bearerToken(req.headers.authorization));
    return { players: await deps.auth.leaderboard(claims) };
  });

  if (deps.invites) {
    const invites = deps.invites;
    app.get('/api/invite/candidates', { onRequest: limit('me') }, async (req) => {
      const claims = deps.auth.verifyToken(bearerToken(req.headers.authorization));
      return invites.candidates(claims);
    });

    app.post<{ Body: { userId: number } }>(
      '/api/invite',
      {
        onRequest: limit('invite'),
        schema: {
          body: {
            type: 'object',
            required: ['userId'],
            additionalProperties: false,
            properties: { userId: { type: 'integer', minimum: 1 } },
          },
        },
      },
      async (req) => {
        const claims = deps.auth.verifyToken(bearerToken(req.headers.authorization));
        return invites.invite(claims, req.body.userId);
      },
    );
  }

  await registerLobbySocket(app, {
    auth: deps.auth,
    hub: deps.hub,
    matches: deps.matches,
    ...deps.socket,
  });

  // The built client (`npm run build:web`). In development Vite serves it and proxies /api, /ws and
  // /health here, so a missing folder is not an error.
  if (existsSync(deps.publicDir)) await app.register(fastifyStatic, { root: deps.publicDir });
  else app.log.warn(`Client not built: ${deps.publicDir} does not exist (run "npm run build:web")`);
  return app;
}
