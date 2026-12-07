import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { noStore } from '../http/headers.js';

/**
 * Operator view of provider health.
 *
 * Breaker counters live in the runtime and are intentionally local to a process. Request logs are
 * the persisted counterpart and are the only record that survives a restart. Showing both on one
 * screen lets an operator tell "the breaker opened here" apart from "this provider has been
 * failing all afternoon" without reading a log file.
 *
 * Superadmin only: the response names every endpoint the deployment may call.
 */

interface HealthRow {
  readonly code: string;
  readonly label: string | null;
  readonly enabled: boolean;
  readonly requests: number;
  readonly failures: number;
  readonly consecutiveFailures: number;
  readonly openUntil: number;
  readonly recentGenerated: number;
  readonly recentFailed: number;
  readonly lastErrorClass: string | null;
}

function requireSuperadmin(request: FastifyRequest, reply: FastifyReply): boolean {
  if (!request.auth) {
    reply.code(401).send({ success: false, error: 'Authentication required' });
    return false;
  }
  if (request.auth.role !== 'superadmin') {
    reply.code(403).send({ success: false, error: 'AI provider management requires superadmin' });
    return false;
  }
  return true;
}

export const aiProviderHealthRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/api/ai/providers/health', async (request: FastifyRequest, reply: FastifyReply) => {
    noStore(reply);
    if (!requireSuperadmin(request, reply)) return reply;

    // A superadmin sees every scope, not just the global catalog. Where a company row overrides a
    // global row with the same code, the company row is the one actually used for that tenant.
    const allRows = await fastify
      .db('ai_providers')
      .where({ active: true })
      .select('code', 'label', 'enabled', 'company_id');
    const byCode = new Map<string, (typeof allRows)[number]>();
    for (const row of allRows) {
      const existing = byCode.get(row.code);
      if (!existing || row.company_id !== null) byCode.set(row.code, row);
    }
    const rows = [...byCode.values()];
    const stats = new Map(fastify.ai.stats().map((entry) => [entry.providerId, entry]));
    const windowStart = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const logged = await fastify
      .db('ai_request_logs')
      .where('create_date', '>=', windowStart)
      .select('provider_code', 'outcome', 'error_class', 'create_date');

    const byProvider = new Map<string, typeof logged>();
    for (const row of logged) {
      const bucket = byProvider.get(row.provider_code) ?? [];
      bucket.push(row);
      byProvider.set(row.provider_code, bucket);
    }

    const providers: HealthRow[] = rows.map((row) => {
      const stat = stats.get(row.code);
      const events = byProvider.get(row.code) ?? [];
      const lastFailed = [...events].reverse().find((event) => event.outcome === 'failed');
      return {
        code: row.code,
        label: row.label ?? null,
        enabled: row.enabled,
        requests: stat?.requests ?? 0,
        failures: stat?.failures ?? 0,
        consecutiveFailures: stat?.consecutiveFailures ?? 0,
        openUntil: stat?.openUntil ?? 0,
        recentGenerated: events.filter((event) => event.outcome === 'generated').length,
        recentFailed: events.filter((event) => event.outcome === 'failed').length,
        lastErrorClass: lastFailed?.error_class ?? null,
      };
    });

    return reply.send({
      generated_at: new Date().toISOString(),
      log_window_start: windowStart,
      providers,
    });
  });
};
