import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { createCatalogProviderQuery } from '../ai/catalog.js';
import { requireGatewayKey } from '../plugins/gateway-auth.plugin.js';
import { noStore } from '../http/headers.js';

/**
 * `GET /v1/models`, in the shape OpenAI clients expect.
 *
 * The model id is the provider `code`, not its label or its upstream model name. That is the same
 * identity the router uses, so a client cannot ask for a model that the catalog does not know
 * about. `model` on the provider row stays an operator detail and is never exposed here.
 *
 * The catalog merge rule (company override wins over the global row with the same code) is the
 * one from `ai/catalog.ts`, re-used rather than reimplemented. A second merge rule here would
 * eventually disagree with the router, and a client would see a model the router cannot route.
 */

interface ModelObject {
  readonly id: string;
  readonly object: 'model';
  readonly created: number;
  readonly owned_by: string;
}

export const gatewayModelsRoutes: FastifyPluginAsync = async (fastify) => {
  const providers = createCatalogProviderQuery(fastify.db);

  fastify.get('/v1/models', async (request: FastifyRequest, reply: FastifyReply) => {
    noStore(reply);
    const key = await requireGatewayKey(request, reply);
    if (!key) return reply;

    let rows = await providers.rows(key.companyId);
    rows = rows.filter((row) => row.enabled);
    if (key.scopes.length > 0) {
      const allowed = new Set(key.scopes);
      rows = rows.filter((row) => allowed.has(row.code));
    }

    // A stable timestamp derived from the rows, not `Date.now()`: two calls in the same catalog
    // state must produce the same list, or a client's cache key churns on every poll.
    const created = 0;
    const data: ModelObject[] = rows.map((row) => ({
      id: row.code,
      object: 'model',
      created,
      owned_by: 'moonwitness',
    }));

    return reply.send({ object: 'list', data });
  });
};
