import type { FastifyPluginAsync } from 'fastify';
import { requireGatewayKey } from '../plugins/gateway-auth.plugin.js';
import { noStore } from '../http/headers.js';

/**
 * `GET /v1/usage` — the customer's view of their own remaining credit.
 *
 * A read must not create a period row: a client that polls this endpoint every minute would
 * otherwise populate the quota table with empty periods and make an operator's billing view
 * meaningless. Absence is reported as zeros, which is also the truthful answer — no period means
 * no credit has been funded.
 */

interface UsageRow {
  readonly period_start: string;
  readonly period_end: string;
  readonly limit_micros: number;
  readonly used_micros: number;
  readonly reserved_micros: number;
}

export const gatewayUsageRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/v1/usage', async (request, reply) => {
    noStore(reply);
    const key = await requireGatewayKey(request, reply);
    if (!key) return reply;

    const row = (await fastify
      .db('ai_quota_periods')
      .where({ company_id: key.companyId })
      .where('period_end', '>', new Date().toISOString())
      .orderBy('period_start', 'desc')
      .first('period_start', 'period_end', 'limit_micros', 'used_micros', 'reserved_micros')) as
      UsageRow | undefined;

    if (!row) {
      return reply.send({
        period_start: null,
        period_end: null,
        limit_micros: 0,
        used_micros: 0,
        reserved_micros: 0,
        remaining_micros: 0,
      });
    }

    const limit = Number(row.limit_micros);
    const used = Number(row.used_micros);
    const reserved = Number(row.reserved_micros);
    return reply.send({
      period_start: row.period_start,
      period_end: row.period_end,
      limit_micros: limit,
      used_micros: used,
      reserved_micros: reserved,
      remaining_micros: Math.max(0, limit - used - reserved),
    });
  });
};
