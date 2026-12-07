import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { Knex } from 'knex';
import {
  isRecord,
  normalizeWorkCode,
  parseWorkUrn,
  WORK_STATUSES,
  type DeliveryStage,
  type JsonObject,
  type OrmPlanSyncPayload,
  type WorkContractPayload,
  type WorkStatus,
} from '@moonwitness/types';
import {
  exportOrmPlanSyncSnapshot,
  Project,
  ProjectTask,
  SyncConflictError,
  syncPlanBundleToOrm,
  updateTaskWorkContract,
  type ExtendedOrmPlanSyncPayload,
  type ExtendedWorkContractPayload,
} from '@moonwitness/orm-project';
import { enqueueNotification } from '@moonwitness/orm-notification';
import { canAccess, type Operation } from '../auth/policy.js';
import { auditSnapshot } from './generic-audit.js';

interface ProjectCodeParams {
  code: string;
}

const WORK_STATUS_SET = new Set<string>(WORK_STATUSES);
const DELIVERY_STAGES: readonly DeliveryStage[] = [
  'local',
  'verified_dev',
  'in_main',
  'released',
  'na',
];
const DELIVERY_STAGE_SET = new Set<string>(DELIVERY_STAGES);
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const PROOF_SHA256_PATTERN = /^[0-9a-f]{64}$/i;

function requireAuth(request: FastifyRequest, reply: FastifyReply): boolean {
  if (!request.auth) {
    reply.code(401).send({ success: false, error: 'Authentication required' });
    return false;
  }
  return true;
}

function isSuperadmin(request: FastifyRequest): boolean {
  return request.auth?.role === 'superadmin';
}

function requireTenantCompanyId(request: FastifyRequest, reply: FastifyReply): number | null {
  if (isSuperadmin(request)) {
    const cid = request.auth?.companyId;
    return typeof cid === 'number' && cid > 0 ? cid : null;
  }
  const cid = request.auth?.companyId;
  if (typeof cid !== 'number' || !Number.isSafeInteger(cid) || cid <= 0) {
    reply.code(403).send({ success: false, error: 'Active company context is required' });
    return null;
  }
  return cid;
}

function requireModelPermissions(
  request: FastifyRequest,
  reply: FastifyReply,
  checks: ReadonlyArray<readonly [model: string, operation: Operation]>
): boolean {
  if (!requireAuth(request, reply)) return false;
  const auth = request.auth!;
  if (auth.role === 'superadmin') return true;
  for (const [model, operation] of checks) {
    if (!canAccess(auth.role, model, operation, auth.groupPermissions)) {
      reply
        .code(403)
        .send({ success: false, error: `Insufficient permission for ${model}:${operation}` });
      return false;
    }
  }
  return true;
}

function isValidWorkStatus(value: unknown): value is WorkStatus {
  return typeof value === 'string' && WORK_STATUS_SET.has(value.trim().toLowerCase());
}

function isValidDeliveryStage(value: unknown): value is DeliveryStage {
  return typeof value === 'string' && DELIVERY_STAGE_SET.has(value);
}

function matchesTaskCode(paramCode: string, planId: string, urnTaskCode: string): boolean {
  const trimmed = paramCode.trim();
  if (!trimmed) return false;
  if (trimmed === urnTaskCode) return true;
  if (trimmed === `${planId}.${urnTaskCode}`) return true;
  try {
    const normalized = normalizeWorkCode(trimmed);
    if (normalized === urnTaskCode) return true;
    if (normalized === normalizeWorkCode(`${planId}.${urnTaskCode}`)) return true;
  } catch {
    return false;
  }
  return false;
}

function parsePlanSyncPayload(
  raw: unknown,
  paramCode: string
): { ok: true; payload: ExtendedOrmPlanSyncPayload } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: 'Body must be a JSON object' };
  if (!isRecord(raw.project)) return { ok: false, error: 'project must be an object' };
  if (!Array.isArray(raw.milestones)) return { ok: false, error: 'milestones must be an array' };
  if (!Array.isArray(raw.tasks)) return { ok: false, error: 'tasks must be an array' };

  const projectCode =
    typeof raw.project.code === 'string' && raw.project.code.trim()
      ? raw.project.code.trim()
      : paramCode;
  if (projectCode !== paramCode) {
    return { ok: false, error: 'project.code must match route :code parameter' };
  }
  if (typeof raw.project.name !== 'string' || !raw.project.name.trim()) {
    return { ok: false, error: 'project.name is required' };
  }
  if (
    typeof raw.project.external_ref !== 'string' ||
    !raw.project.external_ref.trim() ||
    !parseWorkUrn(raw.project.external_ref)
  ) {
    return { ok: false, error: 'project.external_ref must be a valid WorkGraph URN' };
  }

  for (let i = 0; i < raw.milestones.length; i += 1) {
    const m = raw.milestones[i];
    if (!isRecord(m) || typeof m.code !== 'string' || typeof m.name !== 'string') {
      return { ok: false, error: `milestones[${i}] requires string code and name` };
    }
    if (
      typeof m.external_ref !== 'string' ||
      !m.external_ref.trim() ||
      !parseWorkUrn(m.external_ref)
    ) {
      return { ok: false, error: `milestones[${i}].external_ref must be a valid WorkGraph URN` };
    }
  }

  for (let i = 0; i < raw.tasks.length; i += 1) {
    const t = raw.tasks[i];
    if (
      !isRecord(t) ||
      typeof t.code !== 'string' ||
      typeof t.title !== 'string' ||
      typeof t.external_ref !== 'string' ||
      typeof t.status !== 'string' ||
      !isRecord(t.scope_json) ||
      !Array.isArray(t.acceptance_criteria) ||
      !Array.isArray(t.depends_on)
    ) {
      return { ok: false, error: `tasks[${i}] is missing required WorkGraph fields` };
    }
    if (!parseWorkUrn(t.external_ref)) {
      return { ok: false, error: `tasks[${i}].external_ref must be a valid WorkGraph URN` };
    }
    if (!isValidWorkStatus(t.status)) {
      return { ok: false, error: `tasks[${i}].status must be a valid WorkStatus` };
    }
    if (t.work_status !== undefined && !isValidWorkStatus(t.work_status)) {
      return { ok: false, error: `tasks[${i}].work_status must be a valid WorkStatus` };
    }
    if (t.delivery_stage !== undefined && !isValidDeliveryStage(t.delivery_stage)) {
      return { ok: false, error: `tasks[${i}].delivery_stage must be a valid DeliveryStage` };
    }
    if (
      t.commit_sha !== undefined &&
      t.commit_sha !== null &&
      (typeof t.commit_sha !== 'string' || !COMMIT_SHA_PATTERN.test(t.commit_sha))
    ) {
      return { ok: false, error: `tasks[${i}].commit_sha must be a 40-char hex SHA` };
    }
    if (
      t.proof_sha256 !== undefined &&
      t.proof_sha256 !== null &&
      (typeof t.proof_sha256 !== 'string' || !PROOF_SHA256_PATTERN.test(t.proof_sha256))
    ) {
      return { ok: false, error: `tasks[${i}].proof_sha256 must be a 64-char hex SHA-256` };
    }
  }

  return {
    ok: true,
    payload: {
      ...(typeof raw.schema_version === 'string' ? { schema_version: raw.schema_version } : {}),
      ...(raw.sync_origin === 'git' || raw.sync_origin === 'brain' || raw.sync_origin === 'board'
        ? { sync_origin: raw.sync_origin }
        : {}),
      ...(raw.sync_mode === 'full' || raw.sync_mode === 'incremental'
        ? { sync_mode: raw.sync_mode }
        : {}),
      ...(typeof raw.rev === 'string' ? { rev: raw.rev } : {}),
      ...(typeof raw.base_rev === 'string' ? { base_rev: raw.base_rev } : {}),
      ...(Array.isArray(raw.tombstones)
        ? { tombstones: raw.tombstones as ExtendedOrmPlanSyncPayload['tombstones'] }
        : {}),
      project: {
        ...(raw.project as unknown as OrmPlanSyncPayload['project']),
        code: projectCode,
      },
      milestones: raw.milestones as unknown as OrmPlanSyncPayload['milestones'],
      tasks: raw.tasks as unknown as ExtendedOrmPlanSyncPayload['tasks'],
    },
  };
}

function parseWorkContractPayload(
  raw: unknown,
  paramCode: string
):
  | { ok: true; payload: ExtendedWorkContractPayload; projectCode: string }
  | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: 'Body must be a JSON object' };
  if (typeof raw.task_urn !== 'string' || !raw.task_urn.trim()) {
    return { ok: false, error: 'task_urn is required' };
  }
  const parsedUrn = parseWorkUrn(raw.task_urn);
  if (!parsedUrn || !parsedUrn.taskCode) {
    return { ok: false, error: 'task_urn must be a valid task WorkGraph URN' };
  }
  if (!matchesTaskCode(paramCode, parsedUrn.planId, parsedUrn.taskCode)) {
    return {
      ok: false,
      error: `Route :code (${paramCode}) does not match task_urn taskCode (${parsedUrn.taskCode})`,
    };
  }
  if (!isValidWorkStatus(raw.status)) {
    return { ok: false, error: 'status must be a valid WorkStatus' };
  }
  if (raw.work_status !== undefined && !isValidWorkStatus(raw.work_status)) {
    return { ok: false, error: 'work_status must be a valid WorkStatus' };
  }
  if (raw.delivery_stage !== undefined && !isValidDeliveryStage(raw.delivery_stage)) {
    return { ok: false, error: 'delivery_stage must be a valid DeliveryStage' };
  }
  if (typeof raw.model_tier !== 'string' || !raw.model_tier.trim()) {
    return { ok: false, error: 'model_tier is required' };
  }
  if (typeof raw.attempts !== 'number' || !Number.isInteger(raw.attempts) || raw.attempts < 0) {
    return { ok: false, error: 'attempts must be a non-negative integer' };
  }
  if (
    raw.commit_sha !== undefined &&
    raw.commit_sha !== null &&
    (typeof raw.commit_sha !== 'string' || !COMMIT_SHA_PATTERN.test(raw.commit_sha))
  ) {
    return { ok: false, error: 'commit_sha must be a 40-char hex SHA' };
  }
  if (
    raw.proof_sha256 !== undefined &&
    raw.proof_sha256 !== null &&
    (typeof raw.proof_sha256 !== 'string' || !PROOF_SHA256_PATTERN.test(raw.proof_sha256))
  ) {
    return { ok: false, error: 'proof_sha256 must be a 64-char hex SHA-256' };
  }
  return {
    ok: true,
    payload: raw as unknown as ExtendedWorkContractPayload,
    projectCode: parsedUrn.planId,
  };
}

async function writePlanAuditLog(
  db: Knex,
  params: {
    readonly model: string;
    readonly recordId: number;
    readonly operation: string;
    readonly actorId: number | null;
    readonly changes: JsonObject;
  }
): Promise<void> {
  if (!(await db.schema.hasTable('audit_logs'))) return;
  const now = new Date().toISOString();
  await db('audit_logs').insert({
    model: params.model,
    record_id: params.recordId,
    operation: params.operation,
    actor_id: params.actorId,
    changes: JSON.stringify(params.changes),
    active: true,
    create_date: now,
    write_date: now,
    create_uid: params.actorId,
    write_uid: params.actorId,
  });
}

async function tryEmitPlanNotification(
  db: Knex,
  params: {
    readonly recipientId: number;
    readonly companyId: number | null;
    readonly templateCode: string;
    readonly model: string;
    readonly recordId: number;
  }
): Promise<void> {
  if (!params.companyId || params.companyId <= 0 || params.recipientId <= 0) return;
  if (!(await db.schema.hasTable('outbox_events'))) return;
  try {
    await db.transaction(async (trx) => {
      await enqueueNotification(
        {
          recipientId: params.recipientId,
          companyId: params.companyId!,
          templateCode: params.templateCode,
          actorId: params.recipientId,
          resource: { model: params.model, id: params.recordId },
        },
        trx
      );
    });
  } catch {
    // Notification outbox is optional in offline/minimal unit test setups.
  }
}

export const projectPlanSyncRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post<{ Params: ProjectCodeParams }>(
    '/api/projects/:code/plan-sync',
    async (request, reply) => {
      if (
        !requireModelPermissions(request, reply, [
          ['project.project', 'write'],
          ['project.project', 'create'],
          ['project.milestone', 'write'],
          ['project.milestone', 'create'],
          ['project.task', 'write'],
          ['project.task', 'create'],
        ])
      ) {
        return reply;
      }

      const companyId = requireTenantCompanyId(request, reply);
      if (!isSuperadmin(request) && companyId === null) return reply;

      const parsed = parsePlanSyncPayload(request.body, request.params.code);
      if (!parsed.ok) {
        return reply.code(400).send({ success: false, error: parsed.error });
      }

      const existingProject = (await fastify
        .db(Project.tableName)
        .where({ code: parsed.payload.project.code })
        .orWhere({ external_ref: parsed.payload.project.external_ref })
        .first()) as { id: number; company_id: number | null } | undefined;

      if (
        !isSuperadmin(request) &&
        existingProject &&
        existingProject.company_id !== null &&
        Number(existingProject.company_id) !== companyId
      ) {
        return reply
          .code(403)
          .send({ success: false, error: 'Cross-tenant project access denied' });
      }

      const userId = request.auth?.userId;
      let result: Awaited<ReturnType<typeof syncPlanBundleToOrm>>;
      try {
        result = await syncPlanBundleToOrm(fastify.db, parsed.payload, {
          ...(typeof userId === 'number' ? { authorId: userId, triggeredById: userId } : {}),
          ...(companyId !== null ? { companyId } : {}),
        });
      } catch (error) {
        if (error instanceof SyncConflictError) {
          return reply.code(409).send({
            success: false,
            error: error.message,
            expected_rev: error.expectedRev,
            actual_rev: error.actualRev,
          });
        }
        throw error;
      }

      const updatedProject = await fastify
        .db(Project.tableName)
        .where({ id: result.project_id })
        .first();
      await writePlanAuditLog(fastify.db, {
        model: Project.modelName,
        recordId: result.project_id,
        operation: 'plan_sync',
        actorId: typeof userId === 'number' ? userId : null,
        changes: {
          project: auditSnapshot(Project, updatedProject),
          tasks_created: result.tasks_created,
          tasks_updated: result.tasks_updated,
          milestones_created: result.milestones_created,
          milestones_updated: result.milestones_updated,
        },
      });

      if (typeof userId === 'number') {
        await tryEmitPlanNotification(fastify.db, {
          recipientId: userId,
          companyId,
          templateCode: 'project.plan_synced',
          model: Project.modelName,
          recordId: result.project_id,
        });
      }

      return { success: true, data: result };
    }
  );

  fastify.get<{ Params: ProjectCodeParams }>(
    '/api/projects/:code/plan-sync',
    async (request, reply) => {
      if (
        !requireModelPermissions(request, reply, [
          ['project.project', 'read'],
          ['project.milestone', 'read'],
          ['project.task', 'read'],
        ])
      ) {
        return reply;
      }

      const companyId = requireTenantCompanyId(request, reply);
      if (!isSuperadmin(request) && companyId === null) return reply;

      const projectRow = (await fastify
        .db(Project.tableName)
        .where({ code: request.params.code })
        .orWhere({ external_ref: request.params.code })
        .first('id', 'company_id')) as { id: number; company_id: number | null } | undefined;

      if (!projectRow) {
        return reply.code(404).send({ success: false, error: 'Project plan not found' });
      }
      if (
        !isSuperadmin(request) &&
        projectRow.company_id !== null &&
        Number(projectRow.company_id) !== companyId
      ) {
        return reply
          .code(403)
          .send({ success: false, error: 'Cross-tenant project access denied' });
      }

      const snapshot = await exportOrmPlanSyncSnapshot(fastify.db, request.params.code, {
        ...(!isSuperadmin(request) && projectRow.company_id !== null ? { companyId } : {}),
      });
      if (!snapshot) {
        return reply.code(404).send({ success: false, error: 'Project plan not found' });
      }
      return { success: true, data: snapshot };
    }
  );

  fastify.post<{ Params: ProjectCodeParams }>(
    '/api/projects/tasks/:code/work-contract',
    async (request, reply) => {
      if (
        !requireModelPermissions(request, reply, [
          ['project.project', 'read'],
          ['project.task', 'write'],
        ])
      ) {
        return reply;
      }

      const companyId = requireTenantCompanyId(request, reply);
      if (!isSuperadmin(request) && companyId === null) return reply;

      const parsed = parseWorkContractPayload(request.body, request.params.code);
      if (!parsed.ok) {
        return reply.code(400).send({ success: false, error: parsed.error });
      }

      const projectRow = (await fastify
        .db(Project.tableName)
        .where({ code: parsed.projectCode })
        .orWhere({ external_ref: parsed.projectCode })
        .first('id', 'company_id')) as { id: number; company_id: number | null } | undefined;

      if (
        !isSuperadmin(request) &&
        projectRow &&
        projectRow.company_id !== null &&
        Number(projectRow.company_id) !== companyId
      ) {
        return reply.code(403).send({ success: false, error: 'Cross-tenant task access denied' });
      }

      const userId = request.auth?.userId;
      try {
        const result = await updateTaskWorkContract(
          fastify.db,
          request.params.code,
          parsed.payload,
          {
            projectCode: parsed.projectCode,
            ...(typeof userId === 'number' ? { authorId: userId } : {}),
            ...(!isSuperadmin(request) && projectRow?.company_id !== null ? { companyId } : {}),
          }
        );

        const updatedTask = await fastify
          .db(ProjectTask.tableName)
          .where({ id: result.task_id })
          .first();
        await writePlanAuditLog(fastify.db, {
          model: ProjectTask.modelName,
          recordId: result.task_id,
          operation: 'work_contract',
          actorId: typeof userId === 'number' ? userId : null,
          changes: {
            task: auditSnapshot(ProjectTask, updatedTask),
            work_status: result.work_status,
            attempts: result.attempts,
          },
        });

        if (typeof userId === 'number') {
          await tryEmitPlanNotification(fastify.db, {
            recipientId: userId,
            companyId,
            templateCode: 'project.work_contract_updated',
            model: ProjectTask.modelName,
            recordId: result.task_id,
          });
        }

        return { success: true, data: result };
      } catch (error) {
        if (error instanceof SyncConflictError) {
          return reply.code(409).send({
            success: false,
            error: error.message,
            expected_rev: error.expectedRev,
            actual_rev: error.actualRev,
          });
        }
        const message = error instanceof Error ? error.message : 'Task not found';
        if (message.includes('not found')) {
          return reply.code(404).send({ success: false, error: message });
        }
        throw error;
      }
    }
  );
};
