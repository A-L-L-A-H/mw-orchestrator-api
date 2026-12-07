import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { Knex } from 'knex';
import { isRecord } from '@moonwitness/types';
import { noStore } from '../http/headers.js';

const MODEL_KEY_PATTERN = /^[a-z][a-z0-9_:.-]{1,79}$/u;
const PROVIDER_CODE_PATTERN = /^[a-z][a-z0-9_]{1,39}$/u;

interface PricingParams {
  id: string;
}

function requireBillingAdmin(request: FastifyRequest, reply: FastifyReply): boolean {
  const role = request.auth?.role;
  if (role !== 'superadmin' && role !== 'billing_admin') {
    reply.code(403).send({ success: false, error: 'Billing admin role required' });
    return false;
  }
  return true;
}

function invalid(reply: FastifyReply, error: string): FastifyReply {
  return reply.code(400).send({ success: false, error });
}

interface PriceBody {
  [key: string]: unknown;
}

function readPrice(body: unknown): { values?: Record<string, unknown>; error?: string } {
  if (!isRecord(body)) return { error: 'body must be an object' };

  const providerCode = typeof body.provider_code === 'string' ? body.provider_code.trim() : '';
  if (!PROVIDER_CODE_PATTERN.test(providerCode)) {
    return { error: 'provider_code must match provider pattern' };
  }

  const modelKey = typeof body.model_key === 'string' ? body.model_key.trim() : '';
  if (!MODEL_KEY_PATTERN.test(modelKey)) {
    return { error: 'model_key must match model pattern' };
  }

  const inputMicros =
    typeof body.input_micros_per_1k === 'number' ? body.input_micros_per_1k : undefined;
  if (inputMicros === undefined || !Number.isInteger(inputMicros) || inputMicros < 0) {
    return { error: 'input_micros_per_1k must be a non-negative integer' };
  }

  const outputMicros =
    typeof body.output_micros_per_1k === 'number' ? body.output_micros_per_1k : undefined;
  if (outputMicros === undefined || !Number.isInteger(outputMicros) || outputMicros < 0) {
    return { error: 'output_micros_per_1k must be a non-negative integer' };
  }

  const markupBps =
    typeof body.markup_bps === 'number' && Number.isInteger(body.markup_bps) && body.markup_bps >= 0
      ? body.markup_bps
      : 0;

  let effectiveFrom: string | undefined;
  if (body.effective_from !== undefined) {
    if (typeof body.effective_from !== 'string' || Number.isNaN(Date.parse(body.effective_from))) {
      return { error: 'effective_from must be an ISO-8601 date' };
    }
    effectiveFrom = new Date(body.effective_from).toISOString();
  }

  return {
    values: {
      provider_code: providerCode,
      model: modelKey,
      input_micros_per_1k: inputMicros,
      output_micros_per_1k: outputMicros,
      markup_bps: markupBps,
      effective_from: effectiveFrom,
    },
  };
}

export const aiGatewayPricingRoutes: FastifyPluginAsync = async (fastify) => {
  const table = () => fastify.db('ai_model_prices');

  fastify.post('/api/ai/gateway/pricing', async (request, reply) => {
    noStore(reply);
    if (!requireBillingAdmin(request, reply)) return reply;
    const parsed = readPrice(request.body);
    if (parsed.error !== undefined) return invalid(reply, parsed.error);
    const values = parsed.values as Record<string, unknown>;

    const [row] = await table()
      .insert({
        provider_code: String(values.provider_code),
        model: String(values.model),
        input_micros_per_1k: values.input_micros_per_1k,
        output_micros_per_1k: values.output_micros_per_1k,
        markup_bps: values.markup_bps,
        effective_from: values.effective_from ?? new Date().toISOString(),
      })
      .returning('*');

    return reply.code(201).send({ success: true, data: row });
  });

  fastify.patch<{ Params: PricingParams; Body: PriceBody }>(
    '/api/ai/gateway/pricing/:id',
    async (request, reply) => {
      noStore(reply);
      if (!requireBillingAdmin(request, reply)) return reply;
      const id = Number(request.params.id);
      if (!Number.isInteger(id) || id <= 0) return invalid(reply, 'id must be a positive integer');

      const parsed = readPrice(request.body);
      if (parsed.error !== undefined) return invalid(reply, parsed.error);
      const values = parsed.values as Record<string, unknown>;

      const existing = await table().where({ id }).first('id');
      if (!existing) {
        return reply.code(404).send({ success: false, error: 'Price not found' });
      }

      const [row] = await table().where({ id }).update(values).returning('*');
      return reply.send({ success: true, data: row });
    }
  );

  fastify.get('/api/ai/gateway/pricing', async (request, reply) => {
    noStore(reply);
    if (!requireBillingAdmin(request, reply)) return reply;
    const rows = await table().orderBy('effective_from', 'desc').orderBy('id', 'desc');
    return reply.send({ success: true, data: rows });
  });
};
