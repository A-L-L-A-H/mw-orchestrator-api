import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { User } from '@moonwitness/orm-base';
import {
  normalizeWorkStatus,
  ormPriorityToWorkPriority,
  parseWorkUrn,
  workPriorityToOrmPriority,
  workStatusToOrmState,
  type DeliveryStage,
  type OrmMilestoneSyncInput,
  type OrmPlanSyncPayload,
  type OrmPlanSyncResult,
  type OrmTaskSyncInput,
  type WorkContractPayload,
  type WorkPriority,
} from '@moonwitness/types';
import { Milestone, Project, ProjectTask, ProjectTaskDependency, SyncLog } from '../models/index.js';

export type SyncOrigin = 'git' | 'brain' | 'board';

/**
 * Split-authority field ownership matrix across WorkGraph v2 producers (Invariant I1).
 *
 * On updates with an explicit `sync_origin`, only fields owned by that producer are overwritten;
 * fields owned by other producers (and human-only fields) are preserved.
 */
export const SYNC_FIELD_OWNER_MATRIX = {
  git: [
    'code',
    'display_code',
    'external_ref',
    'milestone_id',
    'parent_task_id',
    'title',
    'scope_json',
    'acceptance_criteria_json',
    'depends_on',
  ],
  brain: [
    'work_status',
    'state',
    'state_reason',
    'delivery_stage',
    'model_tier',
    'risk_tier',
    'attempts',
    'evidence_ref',
    'proof_sha256',
    'commit_sha',
  ],
  board: [
    'priority',
    'status_id',
    'size',
    'story_points',
    'due_date',
    'target_date',
    'is_pinned',
    'is_archived',
  ],
} as const satisfies Record<SyncOrigin, readonly string[]>;

export class SyncConflictError extends Error {
  readonly statusCode = 409;
  readonly expectedRev: string | null;
  readonly actualRev: string | null;

  constructor(
    message: string,
    expectedRev: string | null = null,
    actualRev: string | null = null
  ) {
    super(message);
    this.name = 'SyncConflictError';
    this.expectedRev = expectedRev;
    this.actualRev = actualRev;
  }
}

export interface OrmPlanSyncTombstone {
  readonly kind: 'task' | 'milestone';
  readonly code: string;
  readonly external_ref: string;
  readonly deleted_at: string;
}

export interface ExtendedOrmTaskSyncInput extends OrmTaskSyncInput {
  readonly rev?: string | null;
  readonly sync_origin?: SyncOrigin | null;
  readonly base_rev?: string | null;
  readonly deleted_at?: string | null;
}

export interface ExtendedOrmPlanSyncPayload extends OrmPlanSyncPayload {
  readonly sync_origin?: SyncOrigin;
  readonly sync_mode?: 'full' | 'incremental';
  readonly rev?: string | null;
  readonly base_rev?: string | null;
  readonly tombstones?: readonly OrmPlanSyncTombstone[];
  readonly tasks: readonly ExtendedOrmTaskSyncInput[];
}

export interface ExtendedOrmPlanSyncResult extends OrmPlanSyncResult {
  readonly rev: string;
  readonly sync_origin?: SyncOrigin;
  readonly tasks_tombstoned: number;
  readonly deleted_items: number;
  readonly skipped_items: number;
  readonly dependencies_added: number;
  readonly dependencies_removed: number;
}

export interface ExtendedOrmPlanSyncSnapshot extends ExtendedOrmPlanSyncPayload {
  readonly rev: string;
  readonly tombstones: readonly OrmPlanSyncTombstone[];
}

export interface ExtendedWorkContractPayload extends WorkContractPayload {
  readonly base_rev?: string | null;
  readonly sync_origin?: SyncOrigin;
}

export interface SyncPlanBundleOptions {
  readonly authorId?: number;
  readonly companyId?: number | null;
  readonly triggeredById?: number;
  readonly triggerReason?: string;
}

export interface ExportPlanSyncSnapshotOptions {
  readonly companyId?: number | null;
}

export interface UpdateTaskWorkContractOptions {
  readonly authorId?: number;
  readonly companyId?: number | null;
  readonly projectCode?: string;
}

interface ExistingProjectRow {
  id: number;
  company_id: number | null;
  name: string;
  code: string | null;
  external_ref: string | null;
  source_kind: string | null;
  schema_version: string | null;
  target_branch: string | null;
  adr_file: string | null;
  execution_policy_json: string | null;
  rev: string | null;
  sync_origin: string | null;
}

interface ExistingMilestoneRow {
  id: number;
  project_id: number;
  code: string | null;
  external_ref: string | null;
  title: string;
  spec_file: string | null;
  depends_on_json: string | null;
  sort_order: number | null;
  rev: string | null;
  sync_origin: string | null;
  deleted_at: string | null;
}

interface ExistingTaskRow {
  id: number;
  company_id: number | null;
  project_id: number;
  milestone_id: number | null;
  number: number;
  code: string | null;
  display_code: string | null;
  external_ref: string | null;
  title: string;
  state: string | null;
  state_reason: string | null;
  work_status: string | null;
  delivery_stage: string | null;
  priority: string | null;
  model_tier: string | null;
  risk_tier: string | null;
  attempts: number | null;
  scope_json: string | null;
  acceptance_criteria_json: string | null;
  evidence_ref: string | null;
  proof_sha256: string | null;
  commit_sha: string | null;
  rev: string | null;
  sync_origin: string | null;
  deleted_at: string | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function sha256Short(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

async function resolveAuthorId(trx: Knex.Transaction, preferredId?: number): Promise<number> {
  if (typeof preferredId === 'number' && preferredId > 0) return preferredId;
  const user = await trx(User.tableName).orderBy('id', 'asc').first('id');
  if (!user || typeof user.id !== 'number') {
    throw new Error(`syncPlanBundleToOrm requires at least one ${User.tableName} row for author_id.`);
  }
  return user.id;
}

function auditColumns(now: string, authorId: number) {
  return {
    active: true,
    create_date: now,
    write_date: now,
    create_uid: authorId,
    write_uid: authorId,
  };
}

function computeTaskRev(input: {
  code: string;
  display_code: string | null;
  external_ref: string | null;
  milestone_code: string | null;
  title: string;
  work_status: string;
  delivery_stage: string;
  priority: string;
  model_tier: string | null;
  risk_tier: string | null;
  attempts: number;
  scope_json: string | null;
  acceptance_criteria_json: string | null;
  evidence_ref: string | null;
  proof_sha256: string | null;
  commit_sha: string | null;
  deleted_at: string | null;
  depends_on: readonly string[];
}): string {
  return sha256Short({
    code: input.code,
    display_code: input.display_code,
    external_ref: input.external_ref,
    milestone_code: input.milestone_code,
    title: input.title,
    work_status: input.work_status,
    delivery_stage: input.delivery_stage,
    priority: input.priority,
    model_tier: input.model_tier,
    risk_tier: input.risk_tier,
    attempts: input.attempts,
    scope_json: input.scope_json,
    acceptance_criteria_json: input.acceptance_criteria_json,
    evidence_ref: input.evidence_ref,
    proof_sha256: input.proof_sha256,
    commit_sha: input.commit_sha,
    deleted_at: input.deleted_at,
    depends_on: [...input.depends_on].sort(),
  });
}

function computeMilestoneRev(input: {
  code: string;
  external_ref: string | null;
  title: string;
  spec_file: string | null;
  depends_on_json: string | null;
  sort_order: number;
  deleted_at: string | null;
}): string {
  return sha256Short(input);
}

function computeProjectBundleRev(input: {
  project_code: string;
  name: string;
  external_ref: string | null;
  schema_version: string | null;
  target_branch: string | null;
  adr_file: string | null;
  execution_policy_json: string | null;
  milestoneRevs: readonly string[];
  taskRevs: readonly string[];
  tombstoneCodes: readonly string[];
}): string {
  return sha256Short({
    project_code: input.project_code,
    name: input.name,
    external_ref: input.external_ref,
    schema_version: input.schema_version,
    target_branch: input.target_branch,
    adr_file: input.adr_file,
    execution_policy_json: input.execution_policy_json,
    milestoneRevs: [...input.milestoneRevs].sort(),
    taskRevs: [...input.taskRevs].sort(),
    tombstoneCodes: [...input.tombstoneCodes].sort(),
  });
}

function isOriginAllowedField(origin: SyncOrigin | undefined, field: string): boolean {
  if (!origin) return true;
  const owned = SYNC_FIELD_OWNER_MATRIX[origin] as readonly string[];
  return owned.includes(field);
}

/**
 * Transactional, idempotent upsert of a canonical WorkGraph `OrmPlanSyncPayload`
 * into `project_projects`, `project_milestones`, `project_tasks`, and `project_task_dependencies`.
 *
 * Enforces WorkGraph Sync Invariants I1–I5:
 * - I1: Split-authority field-owner matrix across `git`, `brain`, and `board`.
 * - I2: CAS optimistic concurrency (`base_rev` -> `SyncConflictError` 409).
 * - I3: Echo suppression when explicit `sync_origin` and revision match without changes.
 * - I5: Soft tombstones (`deleted_at`, anti-resurrection) and dependency diffing.
 */
export async function syncPlanBundleToOrm(
  db: Knex,
  payload: ExtendedOrmPlanSyncPayload,
  options: SyncPlanBundleOptions = {}
): Promise<ExtendedOrmPlanSyncResult> {
  const startedAtMs = Date.now();
  const startedAt = nowIso();
  const syncOrigin = payload.sync_origin;
  const syncMode = payload.sync_mode ?? 'incremental';

  return db.transaction(async (trx) => {
    const authorId = await resolveAuthorId(trx, options.authorId);
    const requestedCompanyId =
      typeof options.companyId === 'number' && options.companyId > 0 ? options.companyId : null;
    const now = nowIso();

    let projectRow = (await trx(Project.tableName)
      .where({ code: payload.project.code })
      .orWhere({ external_ref: payload.project.external_ref })
      .orWhere({ name: payload.project.name })
      .first()) as ExistingProjectRow | undefined;

    if (projectRow && payload.base_rev !== undefined && payload.base_rev !== null) {
      const actualRev = projectRow.rev ?? null;
      if (actualRev !== payload.base_rev) {
        throw new SyncConflictError(
          `Plan sync CAS conflict for ${payload.project.code}: expected rev ${payload.base_rev}, actual ${actualRev ?? 'none'}`,
          payload.base_rev,
          actualRev
        );
      }
    }

    if (!projectRow) {
      const executionPolicyJson = payload.project.execution_policy
        ? JSON.stringify(payload.project.execution_policy)
        : null;
      const [insertedId] = await trx(Project.tableName)
        .insert({
          company_id: requestedCompanyId,
          name: payload.project.name,
          code: payload.project.code,
          external_ref: payload.project.external_ref,
          source_kind: payload.project.source_kind ?? 'plan_taskos',
          schema_version: payload.project.schema_version ?? payload.schema_version ?? '2.0.0',
          target_branch: payload.project.target_branch ?? 'dev',
          adr_file: payload.project.adr_file ?? null,
          execution_policy_json: executionPolicyJson,
          type: 'project_v2',
          visibility: 'private',
          template: 'roadmap',
          is_active: true,
          is_archived: false,
          last_synced_at: now,
          sync_status: 'synced',
          sync_origin: syncOrigin ?? null,
          ...auditColumns(now, authorId),
        })
        .returning('id');
      const projectId =
        typeof insertedId === 'object' && insertedId !== null
          ? Number((insertedId as { id: number }).id)
          : Number(insertedId);
      projectRow = {
        id: projectId,
        company_id: requestedCompanyId,
        name: payload.project.name,
        code: payload.project.code,
        external_ref: payload.project.external_ref,
        source_kind: payload.project.source_kind ?? 'plan_taskos',
        schema_version: payload.project.schema_version ?? payload.schema_version ?? '2.0.0',
        target_branch: payload.project.target_branch ?? 'dev',
        adr_file: payload.project.adr_file ?? null,
        execution_policy_json: executionPolicyJson,
        rev: null,
        sync_origin: syncOrigin ?? null,
      };
    } else {
      const nextCompanyId = requestedCompanyId ?? projectRow.company_id ?? null;
      const nextExecutionPolicyJson =
        payload.project.execution_policy !== undefined
          ? payload.project.execution_policy
            ? JSON.stringify(payload.project.execution_policy)
            : null
          : projectRow.execution_policy_json;
      if (!syncOrigin || syncOrigin === 'git') {
        await trx(Project.tableName)
          .where({ id: projectRow.id })
          .update({
            company_id: nextCompanyId,
            name: payload.project.name,
            code: payload.project.code,
            external_ref: payload.project.external_ref,
            source_kind: payload.project.source_kind ?? projectRow.source_kind ?? 'plan_taskos',
            schema_version:
              payload.project.schema_version ??
              payload.schema_version ??
              projectRow.schema_version ??
              '2.0.0',
            target_branch: payload.project.target_branch ?? projectRow.target_branch,
            adr_file: payload.project.adr_file ?? projectRow.adr_file,
            execution_policy_json: nextExecutionPolicyJson,
            last_synced_at: now,
            sync_status: 'synced',
            sync_origin: syncOrigin ?? projectRow.sync_origin,
            write_date: now,
            write_uid: authorId,
          });
      }
      projectRow = {
        ...projectRow,
        company_id: nextCompanyId,
        execution_policy_json: nextExecutionPolicyJson,
      };
    }

    const projectId = projectRow.id;
    const effectiveCompanyId = projectRow.company_id ?? requestedCompanyId;

    const existingMilestones = (await trx(Milestone.tableName).where({
      project_id: projectId,
    })) as ExistingMilestoneRow[];
    const milestoneByCode = new Map<string, ExistingMilestoneRow>();
    const milestoneByExt = new Map<string, ExistingMilestoneRow>();
    for (const m of existingMilestones) {
      if (m.code) milestoneByCode.set(m.code, m);
      if (m.external_ref) milestoneByExt.set(m.external_ref, m);
    }

    let milestonesCreated = 0;
    let milestonesUpdated = 0;
    let skippedItems = 0;
    let deletedItems = 0;
    const milestoneIdByCode = new Map<string, number>();
    const milestoneCodeById = new Map<number, string>();
    const milestoneRevs: string[] = [];
    const seenMilestoneIds = new Set<number>();

    for (let idx = 0; idx < payload.milestones.length; idx += 1) {
      const m = payload.milestones[idx]!;
      const existing = milestoneByExt.get(m.external_ref) ?? milestoneByCode.get(m.code);
      const dependsJson = JSON.stringify([...(m.depends_on ?? [])]);
      const sortOrder = m.sort_order ?? idx + 1;

      if (existing?.deleted_at) {
        seenMilestoneIds.add(existing.id);
        skippedItems += 1;
        continue;
      }

      const nextRev = computeMilestoneRev({
        code: m.code,
        external_ref: m.external_ref,
        title: m.name,
        spec_file: m.spec_file ?? existing?.spec_file ?? null,
        depends_on_json: dependsJson,
        sort_order: sortOrder,
        deleted_at: null,
      });

      if (!existing) {
        const [insertedId] = await trx(Milestone.tableName)
          .insert({
            project_id: projectId,
            code: m.code,
            external_ref: m.external_ref,
            title: m.name,
            spec_file: m.spec_file ?? null,
            depends_on_json: dependsJson,
            sort_order: sortOrder,
            state: 'open',
            last_synced_at: now,
            sync_status: 'synced',
            rev: nextRev,
            sync_origin: syncOrigin ?? null,
            ...auditColumns(now, authorId),
          })
          .returning('id');
        const mId =
          typeof insertedId === 'object' && insertedId !== null
            ? Number((insertedId as { id: number }).id)
            : Number(insertedId);
        milestoneIdByCode.set(m.code, mId);
        milestoneCodeById.set(mId, m.code);
        seenMilestoneIds.add(mId);
        milestoneRevs.push(nextRev);
        milestonesCreated += 1;
      } else {
        milestoneIdByCode.set(m.code, existing.id);
        milestoneCodeById.set(existing.id, m.code);
        seenMilestoneIds.add(existing.id);
        if (syncOrigin && syncOrigin !== 'git') {
          milestoneRevs.push(existing.rev ?? nextRev);
        } else if (syncOrigin && existing.sync_origin === syncOrigin && existing.rev === nextRev) {
          milestoneRevs.push(nextRev);
        } else {
          await trx(Milestone.tableName)
            .where({ id: existing.id })
            .update({
              code: m.code,
              external_ref: m.external_ref,
              title: m.name,
              spec_file: m.spec_file ?? existing.spec_file,
              depends_on_json: dependsJson,
              sort_order: sortOrder,
              last_synced_at: now,
              sync_status: 'synced',
              rev: nextRev,
              sync_origin: syncOrigin ?? existing.sync_origin,
              write_date: now,
              write_uid: authorId,
            });
          milestoneRevs.push(nextRev);
          milestonesUpdated += 1;
        }
      }
    }

    const existingTasks = (await trx(ProjectTask.tableName).where({
      project_id: projectId,
    })) as ExistingTaskRow[];
    const taskByCode = new Map<string, ExistingTaskRow>();
    const taskByExt = new Map<string, ExistingTaskRow>();
    const existingTaskById = new Map<number, ExistingTaskRow>();
    let maxNumber = 0;
    for (const t of existingTasks) {
      if (t.number > maxNumber) maxNumber = t.number;
      existingTaskById.set(t.id, t);
      if (t.code) taskByCode.set(t.code, t);
      if (t.external_ref) taskByExt.set(t.external_ref, t);
    }

    const existingDepsAll =
      existingTasks.length > 0
        ? ((await trx(ProjectTaskDependency.tableName).whereIn(
            'task_id',
            existingTasks.map((t) => t.id)
          )) as Array<{ id: number; task_id: number; depends_on_task_id: number }>)
        : [];
    const existingDepsByTaskId = new Map<number, Map<number, number>>();
    for (const dep of existingDepsAll) {
      let inner = existingDepsByTaskId.get(dep.task_id);
      if (!inner) {
        inner = new Map<number, number>();
        existingDepsByTaskId.set(dep.task_id, inner);
      }
      inner.set(dep.depends_on_task_id, dep.id);
    }

    let tasksCreated = 0;
    let tasksUpdated = 0;
    let tasksTombstoned = 0;
    const taskIdByCode = new Map<string, number>();
    const seenTaskIds = new Set<number>();
    const tombstoneCodes: string[] = [];
    const taskRevs: string[] = [];

    const incomingTombstoneCodes = new Set(
      (payload.tombstones ?? []).filter((tb) => tb.kind === 'task').map((tb) => tb.code)
    );

    for (let idx = 0; idx < payload.tasks.length; idx += 1) {
      const t = payload.tasks[idx]!;
      const existing = taskByExt.get(t.external_ref) ?? taskByCode.get(t.code);

      if (existing?.deleted_at) {
        seenTaskIds.add(existing.id);
        skippedItems += 1;
        tombstoneCodes.push(existing.code ?? t.code);
        continue;
      }

      const taskOrigin = (t.sync_origin ?? syncOrigin ?? undefined) as SyncOrigin | undefined;
      if (existing && t.base_rev !== undefined && t.base_rev !== null) {
        const currentTaskRev = existing.rev ?? null;
        if (currentTaskRev !== t.base_rev) {
          throw new SyncConflictError(
            `Task CAS conflict for ${t.code}: expected rev ${t.base_rev}, actual ${currentTaskRev ?? 'none'}`,
            t.base_rev,
            currentTaskRev
          );
        }
      }

      const incomingWorkStatus = normalizeWorkStatus(t.work_status ?? t.status);
      const incomingState = workStatusToOrmState(incomingWorkStatus);
      const incomingMilestoneId = t.milestone_code
        ? (milestoneIdByCode.get(t.milestone_code) ?? null)
        : null;
      const incomingScopeJson = JSON.stringify(t.scope_json);
      const incomingAcJson = JSON.stringify(t.acceptance_criteria);
      const incomingPriority = t.priority ? workPriorityToOrmPriority(t.priority) : null;
      const incomingDeliveryStage = t.delivery_stage ?? 'local';
      const incomingDeletedAt =
        t.deleted_at ?? (incomingTombstoneCodes.has(t.code) ? now : null);

      if (!existing) {
        const nextRev = computeTaskRev({
          code: t.code,
          display_code: t.display_code ?? t.code,
          external_ref: t.external_ref,
          milestone_code: t.milestone_code,
          title: t.title,
          work_status: incomingWorkStatus,
          delivery_stage: incomingDeliveryStage,
          priority: incomingPriority ?? 'none',
          model_tier: t.model_tier ?? null,
          risk_tier: t.risk_tier ?? null,
          attempts: t.attempts ?? 0,
          scope_json: incomingScopeJson,
          acceptance_criteria_json: incomingAcJson,
          evidence_ref: t.evidence_ref ?? null,
          proof_sha256: t.proof_sha256 ?? null,
          commit_sha: t.commit_sha ?? null,
          deleted_at: incomingDeletedAt,
          depends_on: t.depends_on,
        });
        maxNumber += 1;
        const [insertedId] = await trx(ProjectTask.tableName)
          .insert({
            company_id: effectiveCompanyId,
            project_id: projectId,
            author_id: authorId,
            milestone_id: incomingMilestoneId,
            number: maxNumber,
            code: t.code,
            display_code: t.display_code ?? t.code,
            external_ref: t.external_ref,
            title: t.title,
            type: 'task',
            state: incomingState.state,
            state_reason: incomingState.state_reason ?? null,
            work_status: incomingWorkStatus,
            delivery_stage: incomingDeliveryStage,
            priority: incomingPriority ?? 'none',
            model_tier: t.model_tier ?? null,
            risk_tier: t.risk_tier ?? null,
            attempts: t.attempts ?? 0,
            scope_json: incomingScopeJson,
            acceptance_criteria_json: incomingAcJson,
            evidence_ref: t.evidence_ref ?? null,
            proof_sha256: t.proof_sha256 ?? null,
            commit_sha: t.commit_sha ?? null,
            position: idx + 1,
            last_synced_at: now,
            sync_status: 'synced',
            rev: nextRev,
            sync_origin: taskOrigin ?? null,
            deleted_at: incomingDeletedAt,
            ...auditColumns(now, authorId),
          })
          .returning('id');
        const taskId =
          typeof insertedId === 'object' && insertedId !== null
            ? Number((insertedId as { id: number }).id)
            : Number(insertedId);
        taskIdByCode.set(t.code, taskId);
        seenTaskIds.add(taskId);
        if (incomingDeletedAt) {
          tasksTombstoned += 1;
          deletedItems += 1;
          tombstoneCodes.push(t.code);
        } else {
          taskRevs.push(nextRev);
          tasksCreated += 1;
        }
      } else {
        const nextCode = isOriginAllowedField(taskOrigin, 'code')
          ? t.code
          : (existing.code ?? t.code);
        const nextDisplayCode = isOriginAllowedField(taskOrigin, 'display_code')
          ? (t.display_code ?? existing.display_code ?? t.code)
          : (existing.display_code ?? t.code);
        const nextExternalRef = isOriginAllowedField(taskOrigin, 'external_ref')
          ? t.external_ref
          : (existing.external_ref ?? t.external_ref);
        const nextMilestoneId = isOriginAllowedField(taskOrigin, 'milestone_id')
          ? incomingMilestoneId
          : existing.milestone_id;
        const nextTitle = isOriginAllowedField(taskOrigin, 'title') ? t.title : existing.title;
        const nextScopeJson = isOriginAllowedField(taskOrigin, 'scope_json')
          ? incomingScopeJson
          : existing.scope_json;
        const nextAcJson = isOriginAllowedField(taskOrigin, 'acceptance_criteria_json')
          ? incomingAcJson
          : existing.acceptance_criteria_json;

        const nextWorkStatus = isOriginAllowedField(taskOrigin, 'work_status')
          ? incomingWorkStatus
          : normalizeWorkStatus(existing.work_status);
        const nextOrmState = workStatusToOrmState(nextWorkStatus);
        const nextDeliveryStage = isOriginAllowedField(taskOrigin, 'delivery_stage')
          ? (t.delivery_stage ?? existing.delivery_stage ?? 'local')
          : (existing.delivery_stage ?? 'local');
        const nextModelTier = isOriginAllowedField(taskOrigin, 'model_tier')
          ? (t.model_tier ?? existing.model_tier)
          : existing.model_tier;
        const nextRiskTier = isOriginAllowedField(taskOrigin, 'risk_tier')
          ? (t.risk_tier ?? existing.risk_tier)
          : existing.risk_tier;
        const nextAttempts = isOriginAllowedField(taskOrigin, 'attempts')
          ? (t.attempts ?? existing.attempts ?? 0)
          : (existing.attempts ?? 0);
        const nextEvidenceRef = isOriginAllowedField(taskOrigin, 'evidence_ref')
          ? (t.evidence_ref !== undefined ? t.evidence_ref : existing.evidence_ref)
          : existing.evidence_ref;
        const nextProofSha = isOriginAllowedField(taskOrigin, 'proof_sha256')
          ? (t.proof_sha256 !== undefined ? t.proof_sha256 : existing.proof_sha256)
          : existing.proof_sha256;
        const nextCommitSha = isOriginAllowedField(taskOrigin, 'commit_sha')
          ? (t.commit_sha !== undefined ? t.commit_sha : existing.commit_sha)
          : existing.commit_sha;

        const nextPriority = isOriginAllowedField(taskOrigin, 'priority')
          ? (incomingPriority ?? existing.priority ?? 'none')
          : (existing.priority ?? 'none');

        const existingMilestoneCode = nextMilestoneId
          ? (milestoneCodeById.get(nextMilestoneId) ?? null)
          : null;
        const existingDepsSet = existingDepsByTaskId.get(existing.id);
        const effectiveDeps = isOriginAllowedField(taskOrigin, 'depends_on')
          ? t.depends_on
          : existingDepsSet
            ? [...existingDepsSet.keys()]
                .map((depId) => existingTaskById.get(depId)?.code)
                .filter((code): code is string => Boolean(code))
            : [];

        const nextRev = computeTaskRev({
          code: nextCode,
          display_code: nextDisplayCode,
          external_ref: nextExternalRef,
          milestone_code: existingMilestoneCode,
          title: nextTitle,
          work_status: nextWorkStatus,
          delivery_stage: nextDeliveryStage,
          priority: nextPriority,
          model_tier: nextModelTier,
          risk_tier: nextRiskTier,
          attempts: nextAttempts,
          scope_json: nextScopeJson,
          acceptance_criteria_json: nextAcJson,
          evidence_ref: nextEvidenceRef,
          proof_sha256: nextProofSha,
          commit_sha: nextCommitSha,
          deleted_at: incomingDeletedAt,
          depends_on: effectiveDeps,
        });

        taskIdByCode.set(nextCode, existing.id);
        seenTaskIds.add(existing.id);

        const isEcho =
          Boolean(taskOrigin) &&
          existing.sync_origin === taskOrigin &&
          existing.rev === nextRev &&
          !incomingDeletedAt;

        if (isEcho) {
          skippedItems += 1;
          taskRevs.push(nextRev);
        } else {
          await trx(ProjectTask.tableName)
            .where({ id: existing.id })
            .update({
              company_id: effectiveCompanyId ?? existing.company_id ?? null,
              milestone_id: nextMilestoneId,
              code: nextCode,
              display_code: nextDisplayCode,
              external_ref: nextExternalRef,
              title: nextTitle,
              state: nextOrmState.state,
              state_reason: nextOrmState.state_reason ?? null,
              work_status: nextWorkStatus,
              delivery_stage: nextDeliveryStage,
              priority: nextPriority,
              model_tier: nextModelTier,
              risk_tier: nextRiskTier,
              attempts: nextAttempts,
              scope_json: nextScopeJson,
              acceptance_criteria_json: nextAcJson,
              evidence_ref: nextEvidenceRef,
              proof_sha256: nextProofSha,
              commit_sha: nextCommitSha,
              deleted_at: incomingDeletedAt,
              last_synced_at: now,
              sync_status: 'synced',
              rev: nextRev,
              sync_origin: taskOrigin ?? existing.sync_origin,
              write_date: now,
              write_uid: authorId,
            });
          if (incomingDeletedAt) {
            tasksTombstoned += 1;
            deletedItems += 1;
            tombstoneCodes.push(nextCode);
          } else {
            taskRevs.push(nextRev);
            tasksUpdated += 1;
          }
        }
      }
    }

    // Handle full-sync soft tombstoning for removed active tasks & milestones (Invariant I5)
    if (syncMode === 'full') {
      for (const existing of existingTasks) {
        if (existing.deleted_at) {
          tombstoneCodes.push(existing.code ?? String(existing.id));
          continue;
        }
        if (!seenTaskIds.has(existing.id)) {
          await trx(ProjectTask.tableName)
            .where({ id: existing.id })
            .update({
              deleted_at: now,
              write_date: now,
              write_uid: authorId,
            });
          tasksTombstoned += 1;
          deletedItems += 1;
          tombstoneCodes.push(existing.code ?? String(existing.id));
        }
      }
      for (const existingM of existingMilestones) {
        if (!existingM.deleted_at && !seenMilestoneIds.has(existingM.id)) {
          await trx(Milestone.tableName)
            .where({ id: existingM.id })
            .update({
              deleted_at: now,
              write_date: now,
              write_uid: authorId,
            });
          deletedItems += 1;
        }
      }
    } else {
      for (const existing of existingTasks) {
        if (existing.deleted_at && !seenTaskIds.has(existing.id)) {
          tombstoneCodes.push(existing.code ?? String(existing.id));
        }
      }
    }

    // Diff-based reconciliation of DAG dependency edges for active synced tasks (Invariant I5)
    let dependenciesAdded = 0;
    let dependenciesRemoved = 0;
    let dependenciesSynced = 0;

    if (isOriginAllowedField(syncOrigin, 'depends_on')) {
      for (const t of payload.tasks) {
        const taskId = taskIdByCode.get(t.code);
        if (!taskId) continue;
        const desiredDepIds = new Set<number>();
        for (const depCode of t.depends_on) {
          const depId = taskIdByCode.get(depCode);
          if (!depId || depId === taskId) continue;
          desiredDepIds.add(depId);
        }

        const existingMap = existingDepsByTaskId.get(taskId) ?? new Map<number, number>();
        const toDeleteIds: number[] = [];
        for (const [depId, rowId] of existingMap.entries()) {
          if (!desiredDepIds.has(depId)) {
            toDeleteIds.push(rowId);
          }
        }
        if (toDeleteIds.length > 0) {
          await trx(ProjectTaskDependency.tableName).whereIn('id', toDeleteIds).delete();
          dependenciesRemoved += toDeleteIds.length;
        }

        const toInsertRows: Array<Record<string, unknown>> = [];
        for (const depId of desiredDepIds) {
          if (!existingMap.has(depId)) {
            toInsertRows.push({
              task_id: taskId,
              depends_on_task_id: depId,
              kind: 'hard',
              ...auditColumns(now, authorId),
            });
          }
        }
        if (toInsertRows.length > 0) {
          await trx(ProjectTaskDependency.tableName).insert(toInsertRows);
          dependenciesAdded += toInsertRows.length;
        }
        dependenciesSynced += desiredDepIds.size;
      }
    } else {
      for (const taskId of taskIdByCode.values()) {
        dependenciesSynced += existingDepsByTaskId.get(taskId)?.size ?? 0;
      }
    }

    const bundleRev = computeProjectBundleRev({
      project_code: payload.project.code,
      name: payload.project.name,
      external_ref: payload.project.external_ref,
      schema_version: payload.project.schema_version ?? payload.schema_version ?? '2.0.0',
      target_branch: payload.project.target_branch ?? 'dev',
      adr_file: payload.project.adr_file ?? null,
      execution_policy_json: projectRow.execution_policy_json ?? null,
      milestoneRevs,
      taskRevs,
      tombstoneCodes,
    });

    if (projectRow.rev !== bundleRev) {
      await trx(Project.tableName)
        .where({ id: projectId })
        .update({ rev: bundleRev });
    }

    const completedAt = nowIso();
    await trx(SyncLog.tableName).insert({
      project_id: projectId,
      type: syncMode === 'full' ? 'full' : 'incremental',
      status: 'completed',
      total_items: payload.milestones.length + payload.tasks.length,
      created_items: milestonesCreated + tasksCreated,
      updated_items: milestonesUpdated + tasksUpdated,
      deleted_items: deletedItems,
      skipped_items: skippedItems,
      error_items: 0,
      started_at: startedAt,
      completed_at: completedAt,
      duration_ms: Math.max(0, Date.now() - startedAtMs),
      triggered_by_id: options.triggeredById ?? authorId,
      trigger_reason: options.triggerReason ?? `plan-sync:${payload.project.code}`,
      ...auditColumns(completedAt, authorId),
    });

    return {
      project_id: projectId,
      project_code: payload.project.code,
      milestones_created: milestonesCreated,
      milestones_updated: milestonesUpdated,
      tasks_created: tasksCreated,
      tasks_updated: tasksUpdated,
      dependencies_synced: dependenciesSynced,
      total_tasks: payload.tasks.length,
      rev: bundleRev,
      ...(syncOrigin ? { sync_origin: syncOrigin } : {}),
      tasks_tombstoned: tasksTombstoned,
      deleted_items: deletedItems,
      skipped_items: skippedItems,
      dependencies_added: dependenciesAdded,
      dependencies_removed: dependenciesRemoved,
    };
  });
}

/**
 * Backfill `company_id` for existing `project_projects` and `project_tasks` rows where it is null.
 */
export async function backfillProjectCompanyId(
  db: Knex,
  defaultCompanyId: number
): Promise<{ readonly projects_updated: number; readonly tasks_updated: number }> {
  if (!Number.isSafeInteger(defaultCompanyId) || defaultCompanyId <= 0) {
    throw new Error('backfillProjectCompanyId requires a positive integer defaultCompanyId');
  }

  return db.transaction(async (trx) => {
    const projectsUpdated = await trx(Project.tableName)
      .whereNull('company_id')
      .update({ company_id: defaultCompanyId });

    const nullTasks = (await trx(ProjectTask.tableName)
      .whereNull('company_id')
      .select('id', 'project_id')) as Array<{ id: number; project_id: number }>;

    let tasksUpdated = 0;
    if (nullTasks.length > 0) {
      const projectIds = [...new Set(nullTasks.map((t) => t.project_id))];
      const projects = (await trx(Project.tableName)
        .whereIn('id', projectIds)
        .select('id', 'company_id')) as Array<{ id: number; company_id: number | null }>;
      const companyByProjectId = new Map<number, number>();
      for (const p of projects) {
        companyByProjectId.set(p.id, p.company_id ?? defaultCompanyId);
      }
      for (const t of nullTasks) {
        const targetCompanyId = companyByProjectId.get(t.project_id) ?? defaultCompanyId;
        await trx(ProjectTask.tableName)
          .where({ id: t.id })
          .update({ company_id: targetCompanyId });
        tasksUpdated += 1;
      }
    }

    return {
      projects_updated: Number(projectsUpdated),
      tasks_updated: tasksUpdated,
    };
  });
}

/**
 * Read back a deterministic `ExtendedOrmPlanSyncSnapshot` for a synced project.
 */
export async function exportOrmPlanSyncSnapshot(
  db: Knex,
  projectCodeOrRef: string,
  options: ExportPlanSyncSnapshotOptions = {}
): Promise<ExtendedOrmPlanSyncSnapshot | null> {
  let projectQuery = db(Project.tableName).where((qb) => {
    qb.where({ code: projectCodeOrRef }).orWhere({ external_ref: projectCodeOrRef });
  });
  if (typeof options.companyId === 'number' && options.companyId > 0) {
    projectQuery = projectQuery.andWhere({ company_id: options.companyId });
  }
  const project = (await projectQuery.first()) as ExistingProjectRow | undefined;

  if (!project) return null;

  const allMilestonesRows = (await db(Milestone.tableName)
    .where({ project_id: project.id })
    .orderBy('sort_order', 'asc')
    .orderBy('id', 'asc')) as ExistingMilestoneRow[];

  const activeMilestonesRows = allMilestonesRows.filter((m) => !m.deleted_at);
  const deletedMilestonesRows = allMilestonesRows.filter((m) => Boolean(m.deleted_at));

  const milestoneCodeById = new Map<number, string>();
  const milestones: OrmMilestoneSyncInput[] = activeMilestonesRows.map((m) => {
    const code = m.code ?? `${project.code ?? projectCodeOrRef}:M${m.id}`;
    milestoneCodeById.set(m.id, code);
    return {
      code,
      name: m.title,
      external_ref: m.external_ref ?? `${project.external_ref ?? code}:${code}`,
      spec_file: m.spec_file ?? null,
      depends_on: safeJsonParse<string[]>(m.depends_on_json, []),
      sort_order: m.sort_order ?? 0,
    };
  });

  const allTaskRows = (await db(ProjectTask.tableName)
    .where({ project_id: project.id })
    .orderBy('position', 'asc')
    .orderBy('id', 'asc')) as ExistingTaskRow[];

  const activeTaskRows = allTaskRows.filter((t) => !t.deleted_at);
  const deletedTaskRows = allTaskRows.filter((t) => Boolean(t.deleted_at));

  const codeByTaskId = new Map<number, string>();
  for (const t of activeTaskRows) {
    codeByTaskId.set(t.id, t.code ?? String(t.id));
  }

  const depRows =
    activeTaskRows.length > 0
      ? ((await db(ProjectTaskDependency.tableName)
          .whereIn(
            'task_id',
            activeTaskRows.map((t) => t.id)
          )
          .orderBy('id', 'asc')) as Array<{ task_id: number; depends_on_task_id: number }>)
      : [];

  const depsByTaskId = new Map<number, string[]>();
  for (const d of depRows) {
    const depCode = codeByTaskId.get(d.depends_on_task_id);
    if (!depCode) continue;
    const list = depsByTaskId.get(d.task_id) ?? [];
    list.push(depCode);
    depsByTaskId.set(d.task_id, list);
  }

  const tasks: ExtendedOrmTaskSyncInput[] = activeTaskRows.map((t) => {
    const code = t.code ?? String(t.id);
    const workStatus = normalizeWorkStatus(t.work_status);
    const priority = ormPriorityToWorkPriority(t.priority) as WorkPriority | undefined;
    const milestoneCode = t.milestone_id ? (milestoneCodeById.get(t.milestone_id) ?? null) : null;
    const dependsOn = depsByTaskId.get(t.id) ?? [];
    const rev =
      t.rev ??
      computeTaskRev({
        code,
        display_code: t.display_code ?? code,
        external_ref: t.external_ref ?? code,
        milestone_code: milestoneCode,
        title: t.title,
        work_status: workStatus,
        delivery_stage: t.delivery_stage ?? 'local',
        priority: t.priority ?? 'none',
        model_tier: t.model_tier,
        risk_tier: t.risk_tier,
        attempts: t.attempts ?? 0,
        scope_json: t.scope_json,
        acceptance_criteria_json: t.acceptance_criteria_json,
        evidence_ref: t.evidence_ref,
        proof_sha256: t.proof_sha256,
        commit_sha: t.commit_sha,
        deleted_at: null,
        depends_on: dependsOn,
      });

    return {
      code,
      display_code: t.display_code ?? code,
      title: t.title,
      parent_code: null,
      milestone_code: milestoneCode,
      external_ref: t.external_ref ?? code,
      status: workStatus,
      work_status: workStatus,
      delivery_stage: (t.delivery_stage as DeliveryStage | null) ?? 'local',
      ...(priority ? { priority } : {}),
      ...(t.model_tier ? { model_tier: t.model_tier as OrmTaskSyncInput['model_tier'] } : {}),
      ...(t.risk_tier ? { risk_tier: t.risk_tier as OrmTaskSyncInput['risk_tier'] } : {}),
      attempts: t.attempts ?? 0,
      evidence_ref: t.evidence_ref ?? null,
      proof_sha256: t.proof_sha256 ?? null,
      commit_sha: t.commit_sha ?? null,
      scope_json: safeJsonParse(t.scope_json, {
        owner_files: [],
        owner_globs: [],
        verify_commands: [],
        spec_ref: null,
      }),
      acceptance_criteria: safeJsonParse(t.acceptance_criteria_json, []),
      depends_on: dependsOn,
      rev,
      ...(t.sync_origin ? { sync_origin: t.sync_origin as SyncOrigin } : {}),
    };
  });

  const tombstones: OrmPlanSyncTombstone[] = [
    ...deletedTaskRows.map((t) => ({
      kind: 'task' as const,
      code: t.code ?? String(t.id),
      external_ref: t.external_ref ?? t.code ?? String(t.id),
      deleted_at: t.deleted_at!,
    })),
    ...deletedMilestonesRows.map((m) => ({
      kind: 'milestone' as const,
      code: m.code ?? `${project.code ?? projectCodeOrRef}:M${m.id}`,
      external_ref: m.external_ref ?? m.code ?? String(m.id),
      deleted_at: m.deleted_at!,
    })),
  ];

  const bundleRev =
    project.rev ??
    computeProjectBundleRev({
      project_code: project.code ?? projectCodeOrRef,
      name: project.name,
      external_ref: project.external_ref,
      schema_version: project.schema_version,
      target_branch: project.target_branch,
      adr_file: project.adr_file,
      execution_policy_json: project.execution_policy_json,
      milestoneRevs: activeMilestonesRows.map((m) => m.rev ?? ''),
      taskRevs: tasks.map((t) => t.rev ?? ''),
      tombstoneCodes: tombstones.map((tb) => tb.code),
    });

  return {
    schema_version: project.schema_version ?? '2.0.0',
    rev: bundleRev,
    ...(project.sync_origin ? { sync_origin: project.sync_origin as SyncOrigin } : {}),
    project: {
      code: project.code ?? projectCodeOrRef,
      name: project.name,
      external_ref: project.external_ref ?? projectCodeOrRef,
      ...(project.source_kind
        ? { source_kind: project.source_kind as OrmPlanSyncPayload['project']['source_kind'] }
        : {}),
      ...(project.schema_version ? { schema_version: project.schema_version } : {}),
      ...(project.target_branch ? { target_branch: project.target_branch } : {}),
      adr_file: project.adr_file ?? null,
    },
    milestones,
    tasks,
    tombstones,
  };
}

/**
 * Apply a single-task WorkContract lifecycle/proof update (`POST /api/projects/tasks/:code/work-contract`).
 */
export async function updateTaskWorkContract(
  db: Knex,
  taskIdentifier: string,
  payload: ExtendedWorkContractPayload,
  options: UpdateTaskWorkContractOptions = {}
): Promise<{
  readonly updated: boolean;
  readonly task_id: number;
  readonly project_id: number;
  readonly code: string;
  readonly work_status: string;
  readonly attempts: number;
  readonly rev: string;
}> {
  const parsedUrn = parseWorkUrn(payload.task_urn);
  const projectCode = options.projectCode ?? parsedUrn?.planId;
  const scopedCompanyId =
    typeof options.companyId === 'number' && options.companyId > 0 ? options.companyId : null;

  let scopedProjectId: number | null = null;
  if (projectCode) {
    let projectQuery = db(Project.tableName).where((qb) => {
      qb.where({ code: projectCode }).orWhere({ external_ref: projectCode });
    });
    if (scopedCompanyId !== null) {
      projectQuery = projectQuery.andWhere({ company_id: scopedCompanyId });
    }
    const project = (await projectQuery.first('id')) as { id: number } | undefined;
    if (!project) {
      throw new Error(`Project task not found for work-contract: ${taskIdentifier}`);
    }
    scopedProjectId = project.id;
  }

  let taskQuery = db(ProjectTask.tableName).where((qb) => {
    qb.where({ external_ref: payload.task_urn })
      .orWhere({ external_ref: taskIdentifier })
      .orWhere({ code: taskIdentifier })
      .orWhere({ display_code: taskIdentifier });
  });
  if (scopedProjectId !== null) {
    taskQuery = taskQuery.andWhere({ project_id: scopedProjectId });
  }
  if (scopedCompanyId !== null) {
    taskQuery = taskQuery.andWhere({ company_id: scopedCompanyId });
  }

  const existing = (await taskQuery.first()) as ExistingTaskRow | undefined;

  if (!existing || existing.deleted_at) {
    throw new Error(`Project task not found for work-contract: ${taskIdentifier}`);
  }

  if (payload.base_rev !== undefined && payload.base_rev !== null) {
    const actualRev = existing.rev ?? null;
    if (actualRev !== payload.base_rev) {
      throw new SyncConflictError(
        `WorkContract CAS conflict for ${taskIdentifier}: expected rev ${payload.base_rev}, actual ${actualRev ?? 'none'}`,
        payload.base_rev,
        actualRev
      );
    }
  }

  const workStatus = normalizeWorkStatus(payload.work_status ?? payload.status);
  const { state, state_reason } = workStatusToOrmState(workStatus);
  const now = nowIso();
  const nextDeliveryStage = payload.delivery_stage ?? existing.delivery_stage ?? 'local';
  const nextModelTier = payload.model_tier ?? existing.model_tier;
  const nextEvidenceRef =
    payload.evidence_ref !== undefined ? payload.evidence_ref : existing.evidence_ref;
  const nextProofSha =
    payload.proof_sha256 !== undefined ? payload.proof_sha256 : existing.proof_sha256;
  const nextCommitSha =
    payload.commit_sha !== undefined ? payload.commit_sha : existing.commit_sha;

  const milestoneRow = existing.milestone_id
    ? ((await db(Milestone.tableName)
        .where({ id: existing.milestone_id })
        .first('code')) as { code: string | null } | undefined)
    : undefined;
  const depRows = (await db(ProjectTaskDependency.tableName)
    .where({ task_id: existing.id })
    .select('depends_on_task_id')) as Array<{ depends_on_task_id: number }>;
  const depCodes =
    depRows.length > 0
      ? ((await db(ProjectTask.tableName)
          .whereIn(
            'id',
            depRows.map((d) => d.depends_on_task_id)
          )
          .select('code')) as Array<{ code: string | null }>)
          .map((r) => r.code)
          .filter((c): c is string => Boolean(c))
      : [];

  const nextRev = computeTaskRev({
    code: existing.code ?? taskIdentifier,
    display_code: existing.display_code,
    external_ref: existing.external_ref,
    milestone_code: milestoneRow?.code ?? null,
    title: existing.title,
    work_status: workStatus,
    delivery_stage: nextDeliveryStage,
    priority: existing.priority ?? 'none',
    model_tier: nextModelTier,
    risk_tier: existing.risk_tier,
    attempts: payload.attempts,
    scope_json: existing.scope_json,
    acceptance_criteria_json: existing.acceptance_criteria_json,
    evidence_ref: nextEvidenceRef,
    proof_sha256: nextProofSha,
    commit_sha: nextCommitSha,
    deleted_at: null,
    depends_on: depCodes,
  });

  const updateFields: Record<string, unknown> = {
    work_status: workStatus,
    state,
    state_reason: state_reason ?? null,
    delivery_stage: nextDeliveryStage,
    model_tier: nextModelTier,
    attempts: payload.attempts,
    evidence_ref: nextEvidenceRef,
    proof_sha256: nextProofSha,
    commit_sha: nextCommitSha,
    rev: nextRev,
    sync_origin: payload.sync_origin ?? 'brain',
    last_synced_at: now,
    sync_status: 'synced',
    write_date: now,
  };
  if (typeof options.authorId === 'number' && options.authorId > 0) {
    updateFields.write_uid = options.authorId;
  }

  await db(ProjectTask.tableName).where({ id: existing.id }).update(updateFields);

  return {
    updated: true,
    task_id: existing.id,
    project_id: existing.project_id,
    code: existing.code ?? taskIdentifier,
    work_status: workStatus,
    attempts: payload.attempts,
    rev: nextRev,
  };
}
