import { existsSync } from 'node:fs';
import type { GroupPhotos } from '../telegram/photos.js';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { AuthError, type AuthService } from '../auth/service.js';
import type { LobbyHub } from '../lobby/hub.js';
import type { MatchPort } from '../match/runner.js';
import { registerLobbySocket, type LobbySocketOptions } from './ws.js';

export interface ServerDeps {
  auth: AuthService;
  hub: LobbyHub;
  matches?: MatchPort;
  groupPhotos?: GroupPhotos;
  publicDir: string;
  logger?: boolean;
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
    bodyLimit: 16 * 1024,
    // Strict validation: no type coercion and no silently dropped extra fields.
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });

  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof AuthError) return reply.code(err.status).send({ error: err.code });
    if (err.validation) return reply.code(400).send({ error: 'bad_request' });
    req.log.error(err);
    return reply.code(500).send({ error: 'internal' });
  });

  app.get('/health', async () => ({ ok: true }));

  app.post<{ Body: { initData: string; room?: string } }>(
    '/api/auth',
    {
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
    { schema: { params: { type: 'object', properties: { publicId: { type: 'string', pattern: '^[A-Za-z0-9_-]{6,64}$' } } } } },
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

  app.get('/api/me', async (req) => {
    const claims = deps.auth.verifyToken(bearerToken(req.headers.authorization));
    return deps.auth.profile(claims);
  });

  app.get('/api/leaderboard', async (req) => {
    const claims = deps.auth.verifyToken(bearerToken(req.headers.authorization));
    return { players: await deps.auth.leaderboard(claims) };
  });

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
