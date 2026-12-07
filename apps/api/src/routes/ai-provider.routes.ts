import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { Knex } from 'knex';
import { isRecord } from '@moonwitness/types';
import { assertAllowedEndpoint } from '@moonwitness/ai-routing';
import {
  parseProviderEndpoint,
  providerConfigFromRow,
  type AiProviderRow,
} from '@moonwitness/orm-ai-routing';
import type { AiRoutingEnvConfig } from '../config/ai-routing.js';
import { noStore } from '../http/headers.js';

/**
 * Provider management is superadmin-only. The catalog decides where every prompt in the
 * deployment may go, so it is not a per-company setting: a tenant that could add a provider
 * could redirect another tenant's prompts to a host it controls.
 */
const MANAGE_ROLE = 'superadmin';

interface ProviderParams {
  code: string;
}

interface ProviderBody {
  [key: string]: unknown;
}

const WRITABLE_KEYS = [
  'code',
  'label',
  'company_id',
  'retention',
  'endpoint_host',
  'endpoint_port',
  'endpoint_path',
  'dialect',
  'model',
  'response_limit',
  'priority',
  'cost_per_request',
  'secret_ref',
  'enabled',
  'review_notes',
] as const;

const HOST_PATTERN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u;
const CODE_PATTERN = /^[a-z][a-z0-9_]{1,39}$/u;
const SECRET_REF_PATTERN = /^MW_AI_SECRET_[A-Z0-9_]{1,80}$/u;

function requireSuperadmin(request: FastifyRequest, reply: FastifyReply): boolean {
  if (!request.auth) {
    reply.code(401).send({ success: false, error: 'Authentication required' });
    return false;
  }
  if (request.auth.role !== MANAGE_ROLE) {
    reply.code(403).send({ success: false, error: 'AI provider management requires superadmin' });
    return false;
  }
  return true;
}

function present(row: Record<string, unknown>): Record<string, unknown> {
  const catalogRow: AiProviderRow = {
    code: String(row.code),
    label: row.label === null ? undefined : String(row.label),
    retention: row.retention === 'third_party' ? 'third_party' : 'loopback',
    endpoint_host: String(row.endpoint_host),
    endpoint_port: Number(row.endpoint_port),
    endpoint_path: String(row.endpoint_path),
    model: row.model === null ? null : String(row.model),
    priority: Number(row.priority),
    cost_per_request: Number(row.cost_per_request),
    enabled: row.enabled === true || row.enabled === 1,
  };
  let endpoint: string | null = null;
  let configurationError: string | null = null;
  try {
    endpoint = parseProviderEndpoint(catalogRow).url.toString();
  } catch (error) {
    configurationError = error instanceof Error ? error.message : 'invalid endpoint';
  }
  return {
    code: catalogRow.code,
    label: catalogRow.label ?? null,
    company_id: row.company_id === null ? null : Number(row.company_id),
    retention: catalogRow.retention,
    endpoint_host: catalogRow.endpoint_host,
    endpoint_port: catalogRow.endpoint_port,
    endpoint_path: catalogRow.endpoint_path,
    endpoint,
    dialect: row.dialect === 'moonwitness' ? 'moonwitness' : 'openai',
    model: catalogRow.model,
    response_limit: row.response_limit === null ? null : Number(row.response_limit),
    priority: catalogRow.priority,
    cost_per_request: catalogRow.cost_per_request,
    secret_ref: row.secret_ref === null ? null : String(row.secret_ref),
    enabled: catalogRow.enabled,
    review_notes: row.review_notes === null ? null : String(row.review_notes),
    configuration_error: configurationError,
  };
}

function invalid(reply: FastifyReply, message: string): FastifyReply {
  return reply.code(400).send({ success: false, error: message });
}

/**
 * Projects a stored row onto the writable keys only.
 *
 * `present()` is for responses and carries derived fields, so it cannot be replayed into the
 * validator. Booleans are normalised because SQLite stores them as 0/1 while the validator
 * requires a real boolean.
 */
function buildReadableRow(row: Record<string, unknown>): Record<string, unknown> {
  const readable: Record<string, unknown> = {};
  for (const key of WRITABLE_KEYS) {
    if (key === 'enabled') {
      readable.enabled = row.enabled === true || row.enabled === 1;
      continue;
    }
    if (row[key] === undefined) continue;
    readable[key] = row[key];
  }
  return readable;
}

function readString(
  body: ProviderBody,
  key: string,
  options: { optional: boolean; maxLength: number }
): { value?: string; error?: string } {
  const raw = body[key];
  if (raw === undefined || raw === null) {
    return options.optional ? {} : { error: `${key} is required` };
  }
  if (typeof raw !== 'string') return { error: `${key} must be a string` };
  const value = raw.trim();
  if (value.length === 0)
    return options.optional ? { value: undefined } : { error: `${key} is required` };
  if (value.length > options.maxLength) {
    return { error: `${key} must be at most ${options.maxLength} characters` };
  }
  return { value };
}

function readInteger(
  body: ProviderBody,
  key: string,
  options: { optional: boolean; min: number; max: number }
): { value?: number; error?: string } {
  const raw = body[key];
  if (raw === undefined || raw === null) {
    return options.optional ? {} : { error: `${key} is required` };
  }
  if (!Number.isSafeInteger(raw)) return { error: `${key} must be an integer` };
  const value = Number(raw);
  if (value < options.min || value > options.max) {
    return { error: `${key} must be between ${options.min} and ${options.max}` };
  }
  return { value };
}

export interface AiProviderRoutesOptions {
  /** Egress policy the deployment enforces; a row outside it is rejected at write time. */
  readonly egress: AiRoutingEnvConfig['egress'];
  readonly allowedHosts: readonly string[];
}

/**
 * Validates one provider payload against the same egress rules the runtime enforces.
 *
 * Two checks are deliberate duplicates of `ai-routing`: the write path refuses a row the runtime
 * would reject, so an operator learns about a mistake immediately instead of finding routing
 * silently disabled weeks later. The runtime keeps its own check because the database is not the
 * only way a row can appear.
 */
function parseProvider(
  body: unknown,
  options: AiProviderRoutesOptions
): { values: Record<string, unknown>; error?: string } {
  if (!isRecord(body)) return { values: {}, error: 'Request body must be an object' };
  const unknownKey = Object.keys(body).find(
    (key) => !(WRITABLE_KEYS as readonly string[]).includes(key)
  );
  if (unknownKey !== undefined) return { values: {}, error: `Unknown field: ${unknownKey}` };

  const code = readString(body, 'code', { optional: false, maxLength: 40 });
  if (code.error) return { values: {}, error: code.error };
  if (!CODE_PATTERN.test(code.value ?? '')) {
    return { values: {}, error: 'code must be 2-40 lowercase letters, digits, or underscores' };
  }

  const label = readString(body, 'label', { optional: false, maxLength: 120 });
  if (label.error) return { values: {}, error: label.error };

  const retention = body.retention ?? 'loopback';
  if (retention !== 'loopback' && retention !== 'third_party') {
    return { values: {}, error: 'retention must be loopback or third_party' };
  }

  const host = readString(body, 'endpoint_host', { optional: false, maxLength: 253 });
  if (host.error) return { values: {}, error: host.error };
  const endpointHost = (host.value ?? '').toLowerCase();
  if (!HOST_PATTERN.test(endpointHost)) {
    return { values: {}, error: 'endpoint_host must be a bare host name without scheme or port' };
  }

  const port = readInteger(body, 'endpoint_port', { optional: true, min: 1, max: 65_535 });
  if (port.error) return { values: {}, error: port.error };
  const endpointPort = port.value ?? (retention === 'loopback' ? 80 : 443);

  const path = readString(body, 'endpoint_path', { optional: true, maxLength: 512 });
  if (path.error) return { values: {}, error: path.error };
  const endpointPath = path.value ?? '/';
  if (!endpointPath.startsWith('/')) {
    return { values: {}, error: 'endpoint_path must start with /' };
  }
  if (endpointPath.includes('?') || endpointPath.includes('#')) {
    return { values: {}, error: 'endpoint_path must not contain a query string or fragment' };
  }
  if (endpointPath.split('/').some((segment) => segment === '.' || segment === '..')) {
    return { values: {}, error: 'endpoint_path must not contain . or .. segments' };
  }

  const dialect = body.dialect ?? 'openai';
  if (dialect !== 'openai' && dialect !== 'moonwitness') {
    return { values: {}, error: 'dialect must be openai or moonwitness' };
  }

  const responseLimit = readInteger(body, 'response_limit', {
    optional: true,
    min: 1,
    max: 1_000_000,
  });
  if (responseLimit.error) return { values: {}, error: responseLimit.error };

  const priority = readInteger(body, 'priority', { optional: true, min: 0, max: 10_000 });
  if (priority.error) return { values: {}, error: priority.error };
  const cost = readInteger(body, 'cost_per_request', {
    optional: true,
    min: 0,
    max: 1_000_000,
  });
  if (cost.error) return { values: {}, error: cost.error };

  const model = readString(body, 'model', { optional: true, maxLength: 200 });
  if (model.error) return { values: {}, error: model.error };

  const secretRef = readString(body, 'secret_ref', { optional: true, maxLength: 100 });
  if (secretRef.error) return { values: {}, error: secretRef.error };
  if (secretRef.value !== undefined && !SECRET_REF_PATTERN.test(secretRef.value)) {
    return {
      values: {},
      error: 'secret_ref must be an environment variable name matching MW_AI_SECRET_*',
    };
  }

  const reviewNotes = readString(body, 'review_notes', { optional: true, maxLength: 2000 });
  if (reviewNotes.error) return { values: {}, error: reviewNotes.error };

  let enabled = false;
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean')
      return { values: {}, error: 'enabled must be a boolean' };
    enabled = body.enabled;
  }

  let companyId: number | null = null;
  if (body.company_id !== undefined && body.company_id !== null) {
    const parsed = readInteger(body, 'company_id', { optional: false, min: 1, max: 2_147_483_647 });
    if (parsed.error) return { values: {}, error: parsed.error };
    companyId = parsed.value ?? null;
  }

  const candidate: AiProviderRow = {
    code: code.value ?? '',
    retention: retention as 'loopback' | 'third_party',
    endpoint_host: endpointHost,
    endpoint_port: endpointPort,
    endpoint_path: endpointPath,
    priority: priority.value ?? 100,
    cost_per_request: cost.value ?? 0,
    enabled,
  };
  let endpoint: URL;
  try {
    endpoint = parseProviderEndpoint(candidate).url;
  } catch (error) {
    return {
      values: {},
      error: error instanceof Error ? error.message : 'endpoint is not a valid URL',
    };
  }

  // Enforced even for a disabled row: an operator staging a review should learn now, not after
  // they flip the switch and wonder why routing stayed off.
  try {
    assertAllowedEndpoint(endpoint, options.egress, options.allowedHosts);
  } catch (error) {
    // Report the policy that actually rejected the row. Choosing the message from `egress`
    // alone mislabels the common allowlist case, where the host is simply not listed.
    if (options.egress === 'loopback') {
      return {
        values: {},
        error:
          'AI_ROUTING_EGRESS is loopback: only http on localhost, 127.0.0.1, or ::1 is allowed',
      };
    }
    const detail = error instanceof Error ? error.message : '';
    if (/allowlisted host/u.test(detail)) {
      return {
        values: {},
        error:
          options.allowedHosts.length === 0
            ? 'AI_ROUTING_EGRESS is allowlist but AI_ROUTING_ALLOWED_HOSTS is empty; add the host first'
            : `endpoint host must be listed in AI_ROUTING_ALLOWED_HOSTS (${options.allowedHosts.join(', ')}), on the default port, with no path beyond /`,
      };
    }
    return { values: {}, error: detail || 'endpoint is not permitted by the egress policy' };
  }

  // The runtime projection is built here so an inconsistency between the stored row and the
  // routing contract fails the write instead of the request.
  providerConfigFromRow(candidate);

  return {
    values: {
      code: candidate.code,
      label: label.value,
      company_id: companyId,
      retention: candidate.retention,
      endpoint_host: candidate.endpoint_host,
      endpoint_port: candidate.endpoint_port,
      endpoint_path: candidate.endpoint_path,
      dialect,
      model: model.value ?? null,
      response_limit: responseLimit.value ?? null,
      priority: candidate.priority,
      cost_per_request: candidate.cost_per_request,
      secret_ref: secretRef.value ?? null,
      enabled: candidate.enabled,
      review_notes: reviewNotes.value ?? null,
    },
  };
}

export const aiProviderRoutes: FastifyPluginAsync<AiProviderRoutesOptions> = async (
  fastify,
  options
) => {
  const table = (): Knex.QueryBuilder => fastify.db('ai_providers');

  fastify.get('/api/ai/providers', async (request, reply) => {
    noStore(reply);
    if (!requireSuperadmin(request, reply)) return reply;
    const rows = await table()
      .orderBy('company_id', 'asc')
      .orderBy('priority', 'asc')
      .orderBy('code', 'asc');
    return reply.send({
      success: true,
      data: {
        egress: options.egress,
        allowed_hosts: [...options.allowedHosts],
        runtime: fastify.ai.status(),
        items: rows.map((row: Record<string, unknown>) => present(row)),
      },
    });
  });

  fastify.get<{ Params: ProviderParams }>('/api/ai/providers/:code', async (request, reply) => {
    noStore(reply);
    if (!requireSuperadmin(request, reply)) return reply;
    const code = request.params.code;
    const rows = await table().where({ code }).orderBy('company_id', 'asc');
    if (rows.length === 0) {
      return reply.code(404).send({ success: false, error: 'Provider not found' });
    }
    return reply.send({
      success: true,
      data: rows.map((row: Record<string, unknown>) => present(row)),
    });
  });

  fastify.post<{ Body: ProviderBody }>('/api/ai/providers', async (request, reply) => {
    noStore(reply);
    if (!requireSuperadmin(request, reply)) return reply;
    const { values, error } = parseProvider(request.body, options);
    if (error !== undefined) return invalid(reply, error);
    const companyId = values.company_id as number | null;
    const existing = await table()
      .where({ code: String(values.code) })
      .modify((query) => {
        if (companyId === null) query.whereNull('company_id');
        else query.where({ company_id: companyId });
      })
      .first('id');
    if (existing) {
      return reply.code(409).send({ success: false, error: 'Provider code already exists' });
    }
    const [inserted] = await table().insert(values).returning('*');
    await fastify.ai.refresh();
    return reply.code(201).send({
      success: true,
      data: present((inserted ?? values) as Record<string, unknown>),
    });
  });

  fastify.patch<{ Params: ProviderParams; Body: ProviderBody }>(
    '/api/ai/providers/:code',
    async (request, reply) => {
      noStore(reply);
      if (!requireSuperadmin(request, reply)) return reply;
      const code = request.params.code;
      const current = await table().where({ code }).orderBy('company_id', 'asc').first('*');
      if (!current) return reply.code(404).send({ success: false, error: 'Provider not found' });
      // The code is the routing identity: it appears in logs and in the ledger. Changing it would
      // silently detach history, so an operator has to delete and recreate instead.
      if (isRecord(request.body) && request.body.code !== undefined && request.body.code !== code) {
        return invalid(reply, 'code cannot be changed');
      }
      // Merge onto the stored row instead of onto `present(...)` output. `present` adds derived
      // fields (`endpoint`, `configuration_error`) that the validator rightly treats as unknown,
      // so spreading it here made a plain PATCH fail with "Unknown field: endpoint".
      const stored = current as Record<string, unknown>;
      const merged = {
        ...buildReadableRow(stored),
        ...(isRecord(request.body) ? request.body : {}),
        company_id: stored.company_id,
      };
      const { values, error } = parseProvider(merged, options);
      if (error !== undefined) return invalid(reply, error);
      const updated = await table()
        .where({ id: (current as { id: number }).id })
        .update(values);
      if (!updated) return reply.code(404).send({ success: false, error: 'Provider not found' });
      await fastify.ai.refresh();
      const [row] = await table()
        .where({ id: (current as { id: number }).id })
        .select('*');
      return reply.send({
        success: true,
        data: present((row ?? values) as Record<string, unknown>),
      });
    }
  );

  fastify.delete<{ Params: ProviderParams }>('/api/ai/providers/:code', async (request, reply) => {
    noStore(reply);
    if (!requireSuperadmin(request, reply)) return reply;
    const deleted = await table().where({ code: request.params.code }).del();
    if (!deleted) return reply.code(404).send({ success: false, error: 'Provider not found' });
    await fastify.ai.refresh();
    return reply.send({ success: true, data: { deleted } });
  });
};
