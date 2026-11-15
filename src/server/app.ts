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

  await app.register(fastifyStatic, { root: deps.publicDir });
  return app;
}
