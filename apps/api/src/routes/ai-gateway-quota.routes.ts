import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { Knex } from 'knex';
import { isRecord } from '@moonwitness/types';
import { noStore } from '../http/headers.js';
import { setLimit } from '@moonwitness/orm-ai-gateway';

function requireBillingAdmin(request: FastifyRequest, reply: FastifyReply): boolean {
  const role = request.auth?.role;
  if (role !== 'superadmin' && role !== 'billing_admin') {
    reply.code(403).send({ success: false, error: 'Billing admin role required' });
    return false;
  }
  return true;
}

function requireCompany(request: FastifyRequest, reply: FastifyReply): number | null {
  if (!request.auth) {
    reply.code(401).send({ success: false, error: 'Authentication required' });
    return null;
  }
  const companyId = request.auth.companyId;
  if (companyId === undefined) {
    reply.code(403).send({ success: false, error: 'A company context is required' });
    return null;
  }
  return companyId;
}

function invalid(reply: FastifyReply, error: string): FastifyReply {
  return reply.code(400).send({ success: false, error });
}

interface SetLimitBody {
  [key: string]: unknown;
}

function readSetLimit(body: unknown): {
  values?: { limitMicros: number; periodStart?: string };
  error?: string;
} {
  if (!isRecord(body)) return { error: 'body must be an object' };

  const limitMicros = typeof body.limit_micros === 'number' ? body.limit_micros : undefined;
  if (limitMicros === undefined || !Number.isInteger(limitMicros) || limitMicros < 0) {
    return { error: 'limit_micros must be a non-negative integer' };
  }

  let periodStart: string | undefined;
  if (body.period_start !== undefined) {
    if (typeof body.period_start !== 'string' || Number.isNaN(Date.parse(body.period_start))) {
      return { error: 'period_start must be an ISO-8601 date' };
    }
    periodStart = new Date(body.period_start).toISOString();
  }

  return { values: { limitMicros, periodStart } };
}

export const aiGatewayQuotaRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post('/api/ai/gateway/quota/setLimit', async (request, reply) => {
    noStore(reply);
    if (!requireBillingAdmin(request, reply)) return reply;
    const companyId = requireCompany(request, reply);
    if (companyId === null) return reply;

    const parsed = readSetLimit(request.body);
    if (parsed.error !== undefined) return invalid(reply, parsed.error);
    const { limitMicros, periodStart } = parsed.values!;

    await setLimit(fastify.db, { companyId, periodStart }, limitMicros);

    return reply.send({
      success: true,
      data: { company_id: companyId, limit_micros: limitMicros },
    });
  });
};
