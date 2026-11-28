import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AuthService } from '../auth/service.js';
import type { CosmeticsService, Lang } from '../cosmetics/service.js';

export interface CosmeticsRoutesDeps {
  shop: CosmeticsService;
  auth: AuthService;
  /** The rate limit hook of these routes. */
  limit: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
}

/** The shop of cosmetics. Every route is for the platform owner only (for now): the body carries initData. */
export function registerCosmeticsRoutes(app: FastifyInstance, { shop, auth, limit }: CosmeticsRoutesDeps): void {
  const initDataSchema = { type: 'string', minLength: 1, maxLength: 8192 } as const;

  app.post<{ Body: { initData: string } }>(
    '/api/cosmetics',
    {
      onRequest: limit,
      schema: { body: { type: 'object', required: ['initData'], additionalProperties: false, properties: { initData: initDataSchema } } },
    },
    async (req) => shop.view(auth.requireOwner(req.body.initData)),
  );

  // Free items are granted now; for a paid one the answer carries `invoice`, a Stars payment link.
  app.post<{ Body: { initData: string; id: string; lang?: Lang } }>(
    '/api/cosmetics/buy',
    {
      onRequest: limit,
      schema: {
        body: {
          type: 'object',
          required: ['initData', 'id'],
          additionalProperties: false,
          properties: {
            initData: initDataSchema,
            id: { type: 'string', minLength: 1, maxLength: 64 },
            lang: { type: 'string', enum: ['ru', 'en'] },
          },
        },
      },
    },
    async (req) => shop.buy(auth.requireOwner(req.body.initData), req.body.id, req.body.lang),
  );

  // `id` is the item to wear; null takes the slot's item off.
  app.post<{ Body: { initData: string; slot: 'nameplate'; id: string | null } }>(
    '/api/cosmetics/equip',
    {
      onRequest: limit,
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
    async (req) => shop.equip(auth.requireOwner(req.body.initData), req.body.slot, req.body.id),
  );
}
