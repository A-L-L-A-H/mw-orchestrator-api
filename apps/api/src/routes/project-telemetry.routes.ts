import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { Knex } from 'knex';
import { isRecord } from '@moonwitness/types';
import { enqueueNotification } from '@moonwitness/orm-notification';
import {
  AGENT_MODEL_TIERS,
  AGENT_SESSION_STATUSES,
  ESCALATION_DECISIONS,
  ESCALATION_SEVERITIES,
  Milestone,
  Project,
  ProjectAgentSession,
  ProjectEscalation,
  ProjectTask,
  ProjectTaskDependency,
} from '@moonwitness/orm-project';
import { canAccess } from '../auth/policy.js';

interface ProjectCodeParams {
  code: string;
}

interface EscalationIdParams {
  id: string;
}

export interface TelemetryEscalationInput {
  severity: (typeof ESCALATION_SEVERITIES)[number];
  reason: string;
  from_tier?: (typeof AGENT_MODEL_TIERS)[number] | null;
  to_tier?: (typeof AGENT_MODEL_TIERS)[number] | null;
}

export interface TelemetryEventInput {
  session_key: string;
  parent_session_key?: string | null;
  task_code?: string | null;
  agent_name: string;
  model_tier?: (typeof AGENT_MODEL_TIERS)[number] | null;
  model_id?: string | null;
  status: (typeof AGENT_SESSION_STATUSES)[number];
  attempt?: number;
  tokens_in?: number;
  tokens_out?: number;
  cost_usd?: string | number;
  pid?: number | null;
  host_id?: string | null;
  started_at?: string | null;
  heartbeat_at?: string | null;
  ended_at?: string | null;
  summary?: string | null;
  escalation?: TelemetryEscalationInput | null;
}

export interface TelemetryIngestResult {
  sessions_upserted: number;
  escalations_created: number;
  session_ids: number[];
  escalation_ids: number[];
}

export interface ResolveEscalationInput {
  state: 'acknowledged' | 'resolved' | 'dismissed';
  decision?: (typeof ESCALATION_DECISIONS)[number] | null;
  resolution_note?: string | null;
}

const MAX_EVENTS_PER_REQUEST = 50;
const MAX_TEXT_LENGTH = 4000;
const IDEMPOTENCY_CACHE_MAX = 1000;
const TENANT_RATE_WINDOW_MS = 60_000;
const TENANT_RATE_MAX = 120;

const MODEL_TIER_SET = new Set<string>(AGENT_MODEL_TIERS);
const SESSION_STATUS_SET = new Set<string>(AGENT_SESSION_STATUSES);
const ESCALATION_SEVERITY_SET = new Set<string>(ESCALATION_SEVERITIES);
const RESOLVE_STATE_SET = new Set<string>(['acknowledged', 'resolved', 'dismissed']);
const ESCALATION_DECISION_SET = new Set<string>(ESCALATION_DECISIONS);

const SECRET_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bghp_[A-Za-z0-9]{16,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /(api[_-]?key|secret|token|password)\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{6,}['"]?/gi,
];

export function redactTelemetryText(input: string): string {
  let redacted = input.slice(0, MAX_TEXT_LENGTH);
  for (const pattern of SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, '[REDACTED]');
  }
  return redacted;
}

function requireAuth(request: FastifyRequest, reply: FastifyReply): boolean {
  if (!request.auth) {
    reply.code(401).send({ success: false, error: 'Authentication required' });
    return false;
  }
  return true;
}

function requireModelPermission(
  request: FastifyRequest,
  reply: FastifyReply,
  model: string,
  operation: 'read' | 'write'
): boolean {
  if (!requireAuth(request, reply)) return false;
  const auth = request.auth!;
  if (auth.role === 'superadmin') return true;
  if (!canAccess(auth.role, model, operation, auth.groupPermissions)) {
    reply
      .code(403)
      .send({ success: false, error: `Insufficient permission for ${model}:${operation}` });
    return false;
  }
  return true;
}

async function resolveTenantCompanyId(db: Knex, request: FastifyRequest): Promise<number | null> {
  const authCompany = request.auth?.companyId;
  if (typeof authCompany === 'number' && Number.isInteger(authCompany) && authCompany > 0) {
    return authCompany;
  }
  const userId = request.auth?.userId;
  if (typeof userId === 'number') {
    const membership = await db('company_memberships')
      .where({ user_id: userId })
      .orderBy('id', 'asc')
      .first('company_id');
    if (membership && typeof membership.company_id === 'number') {
      return membership.company_id;
    }
  }
  const firstCompany = await db('companies').orderBy('id', 'asc').first('id');
  return firstCompany && typeof firstCompany.id === 'number' ? firstCompany.id : null;
}

function parseCostUsd(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value.toFixed(4);
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed.toFixed(4);
    }
  }
  return '0.0000';
}

function parseTelemetryPayload(
  raw: unknown
): { ok: true; events: TelemetryEventInput[] } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: 'Body must be a JSON object' };
  const rawEvents = Array.isArray(raw.events) ? raw.events : [raw];
  if (rawEvents.length === 0) {
    return { ok: false, error: 'At least one telemetry event is required' };
  }
  if (rawEvents.length > MAX_EVENTS_PER_REQUEST) {
    return {
      ok: false,
      error: `Payload exceeds maximum of ${MAX_EVENTS_PER_REQUEST} events per request`,
    };
  }

  const events: TelemetryEventInput[] = [];
  for (let i = 0; i < rawEvents.length; i += 1) {
    const item = rawEvents[i];
    if (!isRecord(item)) {
      return { ok: false, error: `events[${i}] must be an object` };
    }
    if (typeof item.session_key !== 'string' || !item.session_key.trim()) {
      return { ok: false, error: `events[${i}].session_key is required` };
    }
    if (typeof item.agent_name !== 'string' || !item.agent_name.trim()) {
      return { ok: false, error: `events[${i}].agent_name is required` };
    }
    if (typeof item.status !== 'string' || !SESSION_STATUS_SET.has(item.status)) {
      return { ok: false, error: `events[${i}].status is invalid` };
    }
    if (
      item.model_tier !== undefined &&
      item.model_tier !== null &&
      (typeof item.model_tier !== 'string' || !MODEL_TIER_SET.has(item.model_tier))
    ) {
      return { ok: false, error: `events[${i}].model_tier is invalid` };
    }

    let escalation: TelemetryEscalationInput | null = null;
    if (item.escalation !== undefined && item.escalation !== null) {
      if (!isRecord(item.escalation)) {
        return { ok: false, error: `events[${i}].escalation must be an object` };
      }
      if (
        typeof item.escalation.severity !== 'string' ||
        !ESCALATION_SEVERITY_SET.has(item.escalation.severity)
      ) {
        return { ok: false, error: `events[${i}].escalation.severity is invalid` };
      }
      if (typeof item.escalation.reason !== 'string' || !item.escalation.reason.trim()) {
        return { ok: false, error: `events[${i}].escalation.reason is required` };
      }
      if (
        item.escalation.from_tier !== undefined &&
        item.escalation.from_tier !== null &&
        (typeof item.escalation.from_tier !== 'string' ||
          !MODEL_TIER_SET.has(item.escalation.from_tier))
      ) {
        return { ok: false, error: `events[${i}].escalation.from_tier is invalid` };
      }
      if (
        item.escalation.to_tier !== undefined &&
        item.escalation.to_tier !== null &&
        (typeof item.escalation.to_tier !== 'string' ||
          !MODEL_TIER_SET.has(item.escalation.to_tier))
      ) {
        return { ok: false, error: `events[${i}].escalation.to_tier is invalid` };
      }
      escalation = {
        severity: item.escalation.severity as TelemetryEscalationInput['severity'],
        reason: redactTelemetryText(item.escalation.reason.trim()),
        from_tier:
          typeof item.escalation.from_tier === 'string'
            ? (item.escalation.from_tier as TelemetryEscalationInput['from_tier'])
            : null,
        to_tier:
          typeof item.escalation.to_tier === 'string'
            ? (item.escalation.to_tier as TelemetryEscalationInput['to_tier'])
            : null,
      };
    }

    events.push({
      session_key: item.session_key.trim().slice(0, 255),
      parent_session_key:
        typeof item.parent_session_key === 'string' && item.parent_session_key.trim()
          ? item.parent_session_key.trim().slice(0, 255)
          : null,
      task_code:
        typeof item.task_code === 'string' && item.task_code.trim() ? item.task_code.trim() : null,
      agent_name: item.agent_name.trim().slice(0, 255),
      model_tier:
        typeof item.model_tier === 'string'
          ? (item.model_tier as TelemetryEventInput['model_tier'])
          : null,
      model_id:
        typeof item.model_id === 'string' && item.model_id.trim()
          ? item.model_id.trim().slice(0, 255)
          : null,
      status: item.status as TelemetryEventInput['status'],
      attempt:
        typeof item.attempt === 'number' && Number.isInteger(item.attempt) && item.attempt >= 1
          ? item.attempt
          : 1,
      tokens_in:
        typeof item.tokens_in === 'number' &&
        Number.isInteger(item.tokens_in) &&
        item.tokens_in >= 0
          ? item.tokens_in
          : 0,
      tokens_out:
        typeof item.tokens_out === 'number' &&
        Number.isInteger(item.tokens_out) &&
        item.tokens_out >= 0
          ? item.tokens_out
          : 0,
      cost_usd: parseCostUsd(item.cost_usd),
      pid: typeof item.pid === 'number' && Number.isInteger(item.pid) ? item.pid : null,
      host_id:
        typeof item.host_id === 'string' && item.host_id.trim()
          ? item.host_id.trim().slice(0, 255)
          : null,
      started_at: typeof item.started_at === 'string' ? item.started_at : null,
      heartbeat_at: typeof item.heartbeat_at === 'string' ? item.heartbeat_at : null,
      ended_at: typeof item.ended_at === 'string' ? item.ended_at : null,
      summary: typeof item.summary === 'string' ? redactTelemetryText(item.summary.trim()) : null,
      escalation,
    });
  }

  return { ok: true, events };
}

function parseResolvePayload(
  raw: unknown
): { ok: true; payload: ResolveEscalationInput } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: 'Body must be a JSON object' };
  if (typeof raw.state !== 'string' || !RESOLVE_STATE_SET.has(raw.state)) {
    return {
      ok: false,
      error: 'state must be one of: acknowledged, resolved, dismissed',
    };
  }
  if (
    raw.decision !== undefined &&
    raw.decision !== null &&
    (typeof raw.decision !== 'string' || !ESCALATION_DECISION_SET.has(raw.decision))
  ) {
    return {
      ok: false,
      error: 'decision must be one of: retry, escalate, block, reassign, dismiss',
    };
  }
  if (
    raw.resolution_note !== undefined &&
    raw.resolution_note !== null &&
    typeof raw.resolution_note !== 'string'
  ) {
    return { ok: false, error: 'resolution_note must be a string' };
  }
  return {
    ok: true,
    payload: {
      state: raw.state as ResolveEscalationInput['state'],
      decision:
        typeof raw.decision === 'string'
          ? (raw.decision as ResolveEscalationInput['decision'])
          : null,
      resolution_note:
        typeof raw.resolution_note === 'string'
          ? redactTelemetryText(raw.resolution_note.trim())
          : null,
    },
  };
}

async function safeNotifyEscalation(
  trx: Knex.Transaction,
  companyId: number,
  escalationId: number,
  actorUserId?: number
): Promise<void> {
  const hasOutboxTable = await trx.schema.hasTable('outbox_events');
  if (!hasOutboxTable) return;

  const recipients = await trx('company_memberships')
    .join('users', 'users.id', 'company_memberships.user_id')
    .where('company_memberships.company_id', companyId)
    .where('users.active', true)
    .select('company_memberships.user_id');

  const recipientIds = new Set<number>();
  for (const row of recipients) {
    if (typeof row.user_id === 'number') recipientIds.add(row.user_id);
  }
  if (recipientIds.size === 0 && typeof actorUserId === 'number') {
    recipientIds.add(actorUserId);
  }

  for (const recipientId of recipientIds) {
    await enqueueNotification(
      {
        recipientId,
        companyId,
        templateCode: 'project.escalation_opened',
        resource: {
          model: ProjectEscalation.modelName,
          id: escalationId,
        },
      },
      trx
    );
  }
}

export const projectTelemetryRoutes: FastifyPluginAsync = async (fastify) => {
  const idempotencyCache = new Map<string, TelemetryIngestResult>();
  const tenantRateWindows = new Map<number, { count: number; resetAt: number }>();

  function checkTenantRateLimit(companyId: number): boolean {
    const now = Date.now();
    const existing = tenantRateWindows.get(companyId);
    if (!existing || existing.resetAt <= now) {
      tenantRateWindows.set(companyId, { count: 1, resetAt: now + TENANT_RATE_WINDOW_MS });
      return true;
    }
    if (existing.count >= TENANT_RATE_MAX) {
      return false;
    }
    existing.count += 1;
    return true;
  }

  function rememberIdempotency(key: string, result: TelemetryIngestResult): void {
    if (idempotencyCache.size >= IDEMPOTENCY_CACHE_MAX) {
      const oldestKey = idempotencyCache.keys().next().value;
      if (oldestKey !== undefined) idempotencyCache.delete(oldestKey);
    }
    idempotencyCache.set(key, result);
  }

  fastify.post<{ Params: ProjectCodeParams }>(
    '/api/projects/:code/telemetry',
    async (request, reply) => {
      if (!requireModelPermission(request, reply, ProjectAgentSession.modelName, 'write')) {
        return reply;
      }

      const companyId = await resolveTenantCompanyId(fastify.db, request);
      if (!companyId) {
        return reply.code(403).send({ success: false, error: 'Tenant company context required' });
      }

      if (!checkTenantRateLimit(companyId)) {
        return reply.code(429).send({
          success: false,
          error: 'Telemetry rate limit exceeded for tenant',
        });
      }

      const parsed = parseTelemetryPayload(request.body);
      if (!parsed.ok) {
        return reply.code(400).send({ success: false, error: parsed.error });
      }

      const rawIdempotencyKey = request.headers['idempotency-key'];
      const idempotencyKey =
        typeof rawIdempotencyKey === 'string' && rawIdempotencyKey.trim()
          ? `${companyId}:${request.params.code}:${rawIdempotencyKey.trim()}`
          : null;

      if (idempotencyKey) {
        const cached = idempotencyCache.get(idempotencyKey);
        if (cached) {
          return { success: true, deduplicated: true, data: cached };
        }
      }

      const project = await fastify
        .db(Project.tableName)
        .where({ code: request.params.code })
        .first();
      if (!project) {
        return reply.code(404).send({ success: false, error: 'Project not found' });
      }
      if (typeof project.company_id === 'number' && project.company_id !== companyId) {
        return reply
          .code(403)
          .send({ success: false, error: 'Cross-tenant project access denied' });
      }

      const nowIso = new Date().toISOString();
      const actorId = request.auth?.userId ?? null;

      let crossTenantConflict = false;
      const result: TelemetryIngestResult = {
        sessions_upserted: 0,
        escalations_created: 0,
        session_ids: [],
        escalation_ids: [],
      };

      await fastify.db.transaction(async (trx) => {
        for (const event of parsed.events) {
          let taskId: number | null = null;
          if (event.task_code) {
            const taskRow = await trx(ProjectTask.tableName)
              .where({ project_id: project.id, code: event.task_code })
              .first('id');
            if (taskRow) taskId = Number(taskRow.id);
          }

          const existingSession = await trx(ProjectAgentSession.tableName)
            .where({ session_key: event.session_key })
            .first();

          if (
            existingSession &&
            typeof existingSession.company_id === 'number' &&
            existingSession.company_id !== companyId
          ) {
            crossTenantConflict = true;
            return;
          }

          let sessionId: number;
          if (existingSession) {
            await trx(ProjectAgentSession.tableName)
              .where({ id: existingSession.id })
              .update({
                project_id: project.id,
                task_id: taskId ?? existingSession.task_id ?? null,
                parent_session_key:
                  event.parent_session_key ?? existingSession.parent_session_key ?? null,
                agent_name: event.agent_name,
                model_tier: event.model_tier ?? existingSession.model_tier ?? null,
                model_id: event.model_id ?? existingSession.model_id ?? null,
                status: event.status,
                attempt: event.attempt ?? existingSession.attempt ?? 1,
                tokens_in: event.tokens_in ?? existingSession.tokens_in ?? 0,
                tokens_out: event.tokens_out ?? existingSession.tokens_out ?? 0,
                cost_usd: String(event.cost_usd ?? existingSession.cost_usd ?? '0.0000'),
                pid: event.pid ?? existingSession.pid ?? null,
                host_id: event.host_id ?? existingSession.host_id ?? null,
                started_at: event.started_at ?? existingSession.started_at ?? nowIso,
                heartbeat_at: event.heartbeat_at ?? nowIso,
                ended_at: event.ended_at ?? existingSession.ended_at ?? null,
                summary: event.summary ?? existingSession.summary ?? null,
              });
            sessionId = Number(existingSession.id);
          } else {
            const inserted = await trx(ProjectAgentSession.tableName)
              .insert({
                company_id: companyId,
                project_id: project.id,
                task_id: taskId,
                session_key: event.session_key,
                parent_session_key: event.parent_session_key ?? null,
                agent_name: event.agent_name,
                model_tier: event.model_tier ?? null,
                model_id: event.model_id ?? null,
                status: event.status,
                attempt: event.attempt ?? 1,
                tokens_in: event.tokens_in ?? 0,
                tokens_out: event.tokens_out ?? 0,
                cost_usd: String(event.cost_usd ?? '0.0000'),
                pid: event.pid ?? null,
                host_id: event.host_id ?? null,
                started_at: event.started_at ?? nowIso,
                heartbeat_at: event.heartbeat_at ?? nowIso,
                ended_at: event.ended_at ?? null,
                summary: event.summary ?? null,
              })
              .returning('id');
            sessionId = Number(
              typeof inserted[0] === 'object' ? inserted[0].id : (inserted[0] as number)
            );
          }

          result.sessions_upserted += 1;
          result.session_ids.push(sessionId);

          if (event.escalation) {
            const insertedEsc = await trx(ProjectEscalation.tableName)
              .insert({
                company_id: companyId,
                project_id: project.id,
                task_id: taskId,
                session_id: sessionId,
                severity: event.escalation.severity,
                reason: event.escalation.reason,
                from_tier: event.escalation.from_tier ?? null,
                to_tier: event.escalation.to_tier ?? null,
                state: 'open',
              })
              .returning('id');
            const escalationId = Number(
              typeof insertedEsc[0] === 'object' ? insertedEsc[0].id : (insertedEsc[0] as number)
            );
            result.escalations_created += 1;
            result.escalation_ids.push(escalationId);

            // Audit log ONLY on escalation transitions (never on heartbeat spam)
            await trx('audit_logs').insert({
              model: ProjectEscalation.modelName,
              record_id: escalationId,
              operation: 'create',
              actor_id: actorId,
              changes: JSON.stringify({
                company_id: companyId,
                project_code: request.params.code,
                severity: event.escalation.severity,
                state: 'open',
                from_tier: event.escalation.from_tier ?? null,
                to_tier: event.escalation.to_tier ?? null,
              }),
            });

            await safeNotifyEscalation(
              trx,
              companyId,
              escalationId,
              typeof actorId === 'number' ? actorId : undefined
            );
          }
        }
      });

      if (crossTenantConflict) {
        return reply.code(403).send({
          success: false,
          error: 'Cross-tenant agent session key conflict',
        });
      }

      if (idempotencyKey) {
        rememberIdempotency(idempotencyKey, result);
      }

      return { success: true, deduplicated: false, data: result };
    }
  );

  fastify.get<{ Params: ProjectCodeParams }>(
    '/api/projects/:code/board',
    async (request, reply) => {
      if (!requireModelPermission(request, reply, Project.modelName, 'read')) {
        return reply;
      }

      const companyId = await resolveTenantCompanyId(fastify.db, request);
      if (!companyId) {
        return reply.code(403).send({ success: false, error: 'Tenant company context required' });
      }

      const project = await fastify
        .db(Project.tableName)
        .where({ code: request.params.code })
        .first();
      if (!project) {
        return reply.code(404).send({ success: false, error: 'Project not found' });
      }
      if (typeof project.company_id === 'number' && project.company_id !== companyId) {
        return reply
          .code(403)
          .send({ success: false, error: 'Cross-tenant project access denied' });
      }

      const milestones = await fastify
        .db(Milestone.tableName)
        .where({ project_id: project.id })
        .orderBy('id', 'asc');

      const hasDeletedAt = await fastify.db.schema.hasColumn(ProjectTask.tableName, 'deleted_at');
      const tasksQuery = fastify.db(ProjectTask.tableName).where({ project_id: project.id });
      if (hasDeletedAt) {
        tasksQuery.whereNull('deleted_at');
      }
      const tasks = await tasksQuery.orderBy('position', 'asc').orderBy('id', 'asc');

      const taskIds = tasks.map((t: { id: number }) => t.id);
      const dependencies =
        taskIds.length > 0
          ? await fastify
              .db(ProjectTaskDependency.tableName)
              .whereIn('task_id', taskIds)
              .orderBy('id', 'asc')
          : [];

      const sessions = await fastify
        .db(ProjectAgentSession.tableName)
        .where({ project_id: project.id, company_id: companyId })
        .orderBy('heartbeat_at', 'desc')
        .orderBy('id', 'desc');

      const escalations = await fastify
        .db(ProjectEscalation.tableName)
        .where({ project_id: project.id, company_id: companyId })
        .orderBy('id', 'desc');

      return {
        success: true,
        data: {
          project,
          milestones,
          tasks,
          dependencies,
          sessions,
          escalations,
        },
      };
    }
  );

  fastify.post<{ Params: EscalationIdParams }>(
    '/api/projects/escalations/:id/resolve',
    async (request, reply) => {
      if (!requireModelPermission(request, reply, ProjectEscalation.modelName, 'write')) {
        return reply;
      }

      const escalationId = Number(request.params.id);
      if (!Number.isInteger(escalationId) || escalationId <= 0) {
        return reply.code(400).send({ success: false, error: 'Invalid escalation id' });
      }

      const companyId = await resolveTenantCompanyId(fastify.db, request);
      if (!companyId) {
        return reply.code(403).send({ success: false, error: 'Tenant company context required' });
      }

      const parsed = parseResolvePayload(request.body);
      if (!parsed.ok) {
        return reply.code(400).send({ success: false, error: parsed.error });
      }

      const existing = await fastify
        .db(ProjectEscalation.tableName)
        .where({ id: escalationId })
        .first();
      if (!existing) {
        return reply.code(404).send({ success: false, error: 'Escalation not found' });
      }
      if (typeof existing.company_id === 'number' && existing.company_id !== companyId) {
        return reply.code(403).send({
          success: false,
          error: 'Cross-tenant escalation access denied',
        });
      }

      const nowIso = new Date().toISOString();
      const actorId = request.auth?.userId ?? null;

      let updated: Record<string, unknown> | undefined;
      await fastify.db.transaction(async (trx) => {
        await trx(ProjectEscalation.tableName)
          .where({ id: escalationId })
          .update({
            state: parsed.payload.state,
            decision: parsed.payload.decision ?? existing.decision ?? null,
            resolved_by_id: actorId,
            resolved_at: nowIso,
            resolution_note: parsed.payload.resolution_note ?? existing.resolution_note ?? null,
          });

        await trx('audit_logs').insert({
          model: ProjectEscalation.modelName,
          record_id: escalationId,
          operation: 'write',
          actor_id: actorId,
          changes: JSON.stringify({
            company_id: companyId,
            from_state: existing.state,
            to_state: parsed.payload.state,
            decision: parsed.payload.decision ?? null,
          }),
        });

        updated = await trx(ProjectEscalation.tableName).where({ id: escalationId }).first();
      });

      return { success: true, data: updated };
    }
  );
};
