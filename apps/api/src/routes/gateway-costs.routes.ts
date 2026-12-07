import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { noStore } from '../http/headers.js';

/**
 * Per-company cost view built from the append-only ledger.
 *
 * The numbers come from `ai_usage_events`, the same rows the CSV export reads. Recomputing cost
 * from the current price table here would make an old invoice change when an operator raises a
 * price, which is the failure mode `ai_model_prices.effective_from` exists to prevent.
 */

interface CostRow {
  readonly provider_code: string;
  readonly model: string | null;
  readonly requests: number;
  readonly cost_micros: number;
  readonly prompt_tokens: number;
  readonly completion_tokens: number;
}

function requireCompany(request: FastifyRequest, reply: FastifyReply): number | null {
  const companyId = request.auth?.companyId;
  if (companyId === null || companyId === undefined) {
    reply.code(401).send({ success: false, error: 'Authentication required' });
    return null;
  }
  return companyId;
}

function parseDays(request: FastifyRequest): number | null {
  const raw = (request.query as Record<string, unknown> | undefined)?.days;
  if (raw === undefined) return 30;
  const value = typeof raw === 'string' ? Number(raw) : Number.NaN;
  if (!Number.isInteger(value) || value < 1 || value > 365) return null;
  return value;
}

export const gatewayCostsRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/api/ai/gateway/costs', async (request: FastifyRequest, reply: FastifyReply) => {
    noStore(reply);
    const companyId = requireCompany(request, reply);
    if (companyId === null) return reply;
    const days = parseDays(request);
    if (days === null) {
      return reply
        .code(400)
        .send({ error: { code: 'invalid_days', message: 'days must be 1-365' } });
    }

    const periodEnd = new Date();
    const periodStart = new Date(periodEnd.getTime() - days * 24 * 60 * 60 * 1000);
    const rows = (await fastify
      .db('ai_usage_events')
      .where({ company_id: companyId })
      .where('create_date', '>=', periodStart.toISOString())
      .where('create_date', '<', periodEnd.toISOString())
      .groupBy('provider_slug', 'model_key')
      .select(
        'provider_slug as provider_code',
        'model_key as model',
        fastify.db.raw('COUNT(*) as requests'),
        fastify.db.raw('COALESCE(SUM(cost_micros), 0) as cost_micros'),
        fastify.db.raw('COALESCE(SUM(prompt_tokens), 0) as prompt_tokens'),
        fastify.db.raw('COALESCE(SUM(completion_tokens), 0) as completion_tokens')
      )) as unknown as CostRow[];

    const totalCostMicros = rows.reduce((sum, row) => sum + Number(row.cost_micros), 0);
    const totalRequests = rows.reduce((sum, row) => sum + Number(row.requests), 0);

    return reply.send({
      period_start: periodStart.toISOString(),
      period_end: periodEnd.toISOString(),
      total_cost_micros: totalCostMicros,
      total_requests: totalRequests,
      by_provider: rows.reduce<Record<string, { cost_micros: number; requests: number }>>(
        (acc, row) => {
          const current = acc[row.provider_code] ?? { cost_micros: 0, requests: 0 };
          acc[row.provider_code] = {
            cost_micros: current.cost_micros + Number(row.cost_micros),
            requests: current.requests + Number(row.requests),
          };
          return acc;
        },
        {}
      ),
      by_model: rows.map((row) => ({
        provider_code: row.provider_code,
        model: row.model,
        requests: Number(row.requests),
        cost_micros: Number(row.cost_micros),
        prompt_tokens: Number(row.prompt_tokens),
        completion_tokens: Number(row.completion_tokens),
      })),
    });
  });
};
