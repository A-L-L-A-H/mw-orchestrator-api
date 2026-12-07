import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { Knex } from 'knex';
import { isRecord } from '@moonwitness/types';
import { noStore } from '../http/headers.js';
import { issueGatewayKey, parseScopes, revokeGatewayKey } from '../ai/gateway-keys.js';

/**
 * Administration of customer gateway keys.
 *
 * These routes are for the company that owns the key, not for the customer: the customer only
 * ever sees the raw value once and uses it against `/v1`. Nothing here returns a hash, and no
 * route can list a raw key — after creation the secret does not exist anywhere.
 *
 * Scope is always the caller's company. There is no `company_id` parameter on any route: a
 * superadmin who needs to act for another tenant can switch company, which is already an audited
 * action, rather than gaining a second way to cross the boundary.
 */

const NAME_MAX = 80;
const SCOPE_CODE_PATTERN = /^[a-z][a-z0-9_]{1,39}$/u;

interface KeyParams {
  id: string;
}

const NOT_FOUND = { success: false, error: 'API key not found' } as const;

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

function requireBillingAdmin(request: FastifyRequest, reply: FastifyReply): boolean {
  const role = request.auth?.role;
  if (role !== 'superadmin' && role !== 'billing_admin') {
    reply.code(403).send({ success: false, error: 'Billing admin role required' });
    return false;
  }
  return true;
}

function present(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: Number(row.id),
    name: String(row.name),
    prefix: String(row.prefix),
    scopes: parseScopes(row.scopes),
    rate_limit_rpm: row.rate_limit_rpm === null ? null : Number(row.rate_limit_rpm),
    concurrency_limit: row.concurrency_limit === null ? null : Number(row.concurrency_limit),
    expires_at: row.expires_at ?? null,
    revoked_at: row.revoked_at ?? null,
    last_used_at: row.last_used_at ?? null,
    created_at: row.create_date ?? null,
  };
}

function invalid(reply: FastifyReply, error: string): FastifyReply {
  return reply.code(400).send({ success: false, error });
}

interface CreateBody {
  [key: string]: unknown;
}

function readCreate(body: unknown): { values?: Record<string, unknown>; error?: string } {
  if (!isRecord(body)) return { error: 'body must be an object' };
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (name.length === 0) return { error: 'name is required' };
  if (name.length > NAME_MAX) return { error: `name must be at most ${NAME_MAX} characters` };

  let scopes: string[] | undefined;
  if (body.scopes !== undefined && body.scopes !== null) {
    if (!Array.isArray(body.scopes)) return { error: 'scopes must be an array of provider codes' };
    const parsed = body.scopes.map((value) => (typeof value === 'string' ? value.trim() : ''));
    if (parsed.some((value) => !SCOPE_CODE_PATTERN.test(value))) {
      return { error: 'each scope must be a provider code' };
    }
    scopes = parsed;
  }

  let expiresAt: string | null | undefined;
  if (body.expires_at !== undefined) {
    if (body.expires_at === null) expiresAt = null;
    else if (typeof body.expires_at === 'string' && !Number.isNaN(Date.parse(body.expires_at))) {
      // Normalised to ISO-8601 UTC so the stored value sorts chronologically as a string.
      expiresAt = new Date(body.expires_at).toISOString();
    } else return { error: 'expires_at must be an ISO-8601 date or null' };
  }

  const positiveInt = (
    value: unknown,
    field: string
  ): { value?: number | null; error?: string } => {
    if (value === undefined || value === null) return { value: null };
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
      return { error: `${field} must be a positive integer` };
    }
    return { value };
  };

  const rpm = positiveInt(body.rate_limit_rpm, 'rate_limit_rpm');
  if (rpm.error) return { error: rpm.error };
  const concurrency = positiveInt(body.concurrency_limit, 'concurrency_limit');
  if (concurrency.error) return { error: concurrency.error };

  return {
    values: {
      name,
      scopes,
      expires_at: expiresAt,
      rate_limit_rpm: rpm.value,
      concurrency_limit: concurrency.value,
    },
  };
}

export const aiGatewayKeyRoutes: FastifyPluginAsync = async (fastify) => {
  const table = (): Knex.QueryBuilder => fastify.db('ai_api_keys');

  fastify.get('/api/ai/gateway/keys', async (request, reply) => {
    noStore(reply);
    const companyId = requireCompany(request, reply);
    if (companyId === null) return reply;
    const rows = await table().where({ company_id: companyId }).orderBy('id', 'desc');
    return reply.send({
      success: true,
      data: rows.map((row: Record<string, unknown>) => present(row)),
    });
  });

  fastify.post<{ Body: CreateBody }>('/api/ai/gateway/keys', async (request, reply) => {
    noStore(reply);
    const companyId = requireCompany(request, reply);
    if (companyId === null) return reply;
    if (!requireBillingAdmin(request, reply)) return reply;
    const parsed = readCreate(request.body);
    if (parsed.error !== undefined) return invalid(reply, parsed.error);
    const values = parsed.values as Record<string, unknown>;

    const { issued, id } = await issueGatewayKey(
      fastify.db,
      { companyId, userId: request.auth?.userId ?? 0 },
      {
        name: String(values.name),
        scopes: values.scopes as string[] | undefined,
        expiresAt: values.expires_at as string | null | undefined,
        rateLimitRpm: values.rate_limit_rpm as number | null | undefined,
        concurrencyLimit: values.concurrency_limit as number | null | undefined,
      }
    );

    const row = await table().where({ id }).first('*');
    // The only response in the gateway that carries a secret. `key` is not a column and is never
    // written to a log: it exists in this object and in the operator's clipboard.
    return reply.code(201).send({
      success: true,
      data: { ...present((row ?? {}) as Record<string, unknown>), key: issued.key },
    });
  });

  fastify.delete<{ Params: KeyParams }>('/api/ai/gateway/keys/:id', async (request, reply) => {
    noStore(reply);
    const companyId = requireCompany(request, reply);
    if (companyId === null) return reply;
    if (!requireBillingAdmin(request, reply)) return reply;
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) return invalid(reply, 'id must be a positive integer');

    const revoked = await revokeGatewayKey(fastify.db, companyId, id);
    if (!revoked) {
      // Already revoked and never-existed are the same answer: the caller's desired end state
      // (no working key) already holds, and distinguishing them would leak key existence.
      const existing = await table().where({ id, company_id: companyId }).first('id');
      if (!existing) return reply.code(404).send(NOT_FOUND);
      return reply.send({ success: true, data: { id, revoked: true } });
    }
    return reply.send({ success: true, data: { id, revoked: true } });
  });
};
