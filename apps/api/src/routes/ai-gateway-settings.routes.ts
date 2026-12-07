import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { isRecord } from '@moonwitness/types';
import { AiGatewaySetting } from '@moonwitness/orm-ai-gateway';
import { noStore } from '../http/headers.js';

function requireBillingAdmin(request: FastifyRequest, reply: FastifyReply): number | null {
  const role = request.auth?.role;
  if (role !== 'superadmin' && role !== 'billing_admin') {
    reply.code(403).send({ success: false, error: 'Billing admin role required' });
    return null;
  }
  const companyId = request.auth?.companyId;
  if (companyId === undefined) {
    reply.code(403).send({ success: false, error: 'A company context is required' });
    return null;
  }
  return companyId;
}

async function readSettings(db: import('knex').Knex, companyId: number) {
  const row = await AiGatewaySetting.query(db).findOne({ company_id: companyId });
  return {
    company_id: companyId,
    request_logs_enabled: row?.request_logs_enabled ?? false,
    retention_days: row?.retention_days ?? 30,
  };
}

/** GET/PATCH /api/ai/gateway/settings — tenant-level routing telemetry controls. */
export const aiGatewaySettingsRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/api/ai/gateway/settings', async (request, reply) => {
    const companyId = requireBillingAdmin(request, reply);
    if (companyId === null) return reply;
    noStore(reply);
    return reply.send({ success: true, data: await readSettings(fastify.db, companyId) });
  });

  fastify.patch('/api/ai/gateway/settings', async (request, reply) => {
    const companyId = requireBillingAdmin(request, reply);
    if (companyId === null) return reply;
    if (!isRecord(request.body)) {
      return reply.code(400).send({ success: false, error: 'body must be an object' });
    }
    const body = request.body;
    const values: Record<string, unknown> = {};
    if ('request_logs_enabled' in body) {
      if (typeof body.request_logs_enabled !== 'boolean') {
        return reply
          .code(400)
          .send({ success: false, error: 'request_logs_enabled must be boolean' });
      }
      values.request_logs_enabled = body.request_logs_enabled;
    }
    if ('retention_days' in body) {
      const days = body.retention_days;
      if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 365) {
        return reply.code(400).send({ success: false, error: 'retention_days must be 1–365' });
      }
      values.retention_days = days;
    }
    if (Object.keys(values).length === 0) {
      return reply.code(400).send({ success: false, error: 'no settings provided' });
    }
    noStore(reply);
    const existing = await AiGatewaySetting.query(fastify.db).findOne({ company_id: companyId });
    if (existing) {
      await fastify.db('ai_gateway_settings').where({ id: existing.id }).update(values);
    } else {
      await fastify.db('ai_gateway_settings').insert({
        company_id: companyId,
        request_logs_enabled: values.request_logs_enabled ?? false,
        retention_days: values.retention_days ?? 30,
      });
    }
    return reply.send({ success: true, data: await readSettings(fastify.db, companyId) });
  });
};
