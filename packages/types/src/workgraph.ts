/**
 * Unified WorkGraph v2 Contract shared across:
 * - `docs/roadmap/` (sharded milestone manifest & cards)
 * - `mw-taskos` (`plan-taskos` CLI, MCP, SQLite Brain, and adapters)
 * - `@moonwitness/orm-project` + `@moonwitness/api` (`plan-sync` / `work-contract`)
 */

export const WORKGRAPH_SCHEMA_VERSION = '2.0.0' as const;

export type WorkStatus =
  'backlog' | 'todo' | 'in_progress' | 'review' | 'blocked' | 'done' | 'skipped' | 'cancelled';

export const WORK_STATUSES: readonly WorkStatus[] = [
  'backlog',
  'todo',
  'in_progress',
  'review',
  'blocked',
  'done',
  'skipped',
  'cancelled',
] as const;

export type LegacyRoadmapStatus = 'todo' | 'in_progress' | 'blocked' | 'complete';

export type DeliveryStage = 'local' | 'verified_dev' | 'in_main' | 'released' | 'na';

export const DELIVERY_STAGES: readonly DeliveryStage[] = [
  'local',
  'verified_dev',
  'in_main',
  'released',
  'na',
] as const;

export const SYNC_ORIGINS = ['git', 'brain', 'board'] as const;

export type WorkPriority = 'p0' | 'p1' | 'p2' | 'p3';

export type OrmProjectPriority = 'critical' | 'high' | 'medium' | 'low' | 'none';

export type ModelTier = 'fast' | 'standard' | 'deep' | 'human';

export type LegacyModelTier = ModelTier | 'flash' | 'neon' | 'argon';

export type RiskTier = 'R0' | 'R1' | 'R2' | 'R3' | 'R4';

export type PlanSourceKind = 'manual' | 'github' | 'plan_taskos' | 'roadmap';

export type WorkTaskKind = 'task' | 'milestone' | 'epic' | 'subtask' | 'gate';

export interface WorkRepoIdentity {
  readonly org: string;
  readonly name: string;
  readonly target_branch: string;
}

export interface WorkExecutionPolicy {
  readonly max_attempts_per_task: number;
  readonly default_model_tier: LegacyModelTier;
  readonly escalation_chain: readonly LegacyModelTier[];
  readonly require_clean_scope: boolean;
  readonly auto_commit: boolean;
  readonly model_routing?: Readonly<Record<string, string>>;
}

export interface WorkWaveSummary {
  readonly total: number;
  readonly done: number;
  readonly in_progress: number;
  readonly review: number;
  readonly blocked: number;
  readonly todo: number;
  readonly open: number;
}

export interface WorkWaveRef {
  readonly id: string;
  readonly title: string;
  readonly wave_file: string;
  readonly spec_file?: string;
  readonly depends_on: readonly string[];
  readonly summary?: WorkWaveSummary;
  readonly open_ids?: readonly string[];
  readonly ready_ids?: readonly string[];
}

export interface WorkPlanManifest {
  readonly schemaVersion?: 2;
  readonly schema_version: typeof WORKGRAPH_SCHEMA_VERSION | '1.0.0';
  readonly plan_id: string;
  readonly title: string;
  readonly description?: string;
  readonly repo: WorkRepoIdentity;
  readonly adr_file?: string;
  readonly execution_policy: WorkExecutionPolicy;
  readonly projections: {
    readonly github_fold_mode: 'plan' | 'wave' | 'task';
    readonly taskos_project: string;
    readonly orm_project_code: string;
    readonly roadmap_checklist?: string;
  };
  readonly summary?: WorkWaveSummary;
  readonly waves: readonly WorkWaveRef[];
}

export interface WorkTaskLifecycle {
  readonly status: WorkStatus;
  readonly delivery_stage: DeliveryStage;
  readonly priority?: WorkPriority;
  readonly model_tier?: LegacyModelTier;
  readonly risk_tier?: RiskTier;
  readonly attempts: number;
  readonly blocked_reason?: string;
}

export interface WorkTaskInvariant {
  readonly id: string;
  readonly rule: string;
}

export interface WorkTaskGovernance {
  readonly owner_files: readonly string[];
  readonly owner_globs?: readonly string[];
  readonly invariants?: readonly WorkTaskInvariant[];
  readonly do_not?: readonly string[];
}

export interface WorkVerifyCommand {
  readonly cmd: string;
  readonly cwd?: string;
  readonly expected_exit_code?: number;
  readonly expected_output?: string;
}

export interface WorkTaskVerification {
  readonly commands: readonly WorkVerifyCommand[];
  readonly acceptance_criteria: readonly string[];
}

export interface WorkTaskProjections {
  readonly taskos_code?: string;
  readonly orm_task_code?: string;
  readonly external_ref?: string;
  readonly evidence_ref?: string;
  readonly github_issue_number?: number | null;
  readonly commit_sha?: string | null;
  readonly labels?: readonly string[];
  readonly assignee?: string | null;
}

export interface WorkTaskContract {
  readonly urn: string;
  readonly code: string;
  readonly display_code: string;
  readonly kind: WorkTaskKind;
  readonly title: string;
  readonly output?: string;
  readonly lifecycle: WorkTaskLifecycle;
  readonly governance: WorkTaskGovernance;
  readonly graph: { readonly depends_on: readonly string[] };
  readonly knowledge: {
    readonly spec_files?: readonly string[];
    readonly adr_files?: readonly string[];
    readonly invariant_urns?: readonly string[];
    readonly doc_urns?: readonly string[];
  };
  readonly verification: WorkTaskVerification;
  readonly projections: WorkTaskProjections;
}

export interface WorkWaveShard {
  readonly schema_version: typeof WORKGRAPH_SCHEMA_VERSION | '1.0.0';
  readonly plan_id: string;
  readonly wave_id: string;
  readonly title: string;
  readonly spec_file?: string;
  readonly tasks: readonly WorkTaskContract[];
}

export interface OrmProjectSyncInput {
  readonly code: string;
  readonly name: string;
  readonly external_ref: string;
  readonly source_kind?: PlanSourceKind;
  readonly schema_version?: string;
  readonly target_branch?: string;
  readonly adr_file?: string | null;
  readonly execution_policy?: WorkExecutionPolicy | null;
}

export interface OrmMilestoneSyncInput {
  readonly code: string;
  readonly name: string;
  readonly external_ref: string;
  readonly spec_file?: string | null;
  readonly depends_on?: readonly string[];
  readonly sort_order?: number;
}

export interface OrmTaskSyncInput {
  readonly code: string;
  readonly display_code?: string;
  readonly title: string;
  readonly parent_code: string | null;
  readonly milestone_code: string | null;
  readonly external_ref: string;
  readonly status: string;
  readonly work_status?: WorkStatus;
  readonly delivery_stage?: DeliveryStage;
  readonly priority?: WorkPriority;
  readonly model_tier?: LegacyModelTier;
  readonly risk_tier?: RiskTier;
  readonly attempts?: number;
  readonly evidence_ref?: string | null;
  readonly commit_sha?: string | null;
  readonly proof_sha256?: string | null;
  readonly labels?: readonly string[];
  readonly scope_json: {
    readonly owner_files: readonly string[];
    readonly owner_globs?: readonly string[];
    readonly verify_commands: readonly string[];
    readonly spec_ref: string | null;
  };
  readonly acceptance_criteria: readonly { readonly text: string; readonly done: boolean }[];
  readonly depends_on: readonly string[];
}

export interface OrmPlanSyncPayload {
  readonly schema_version?: string;
  readonly project: OrmProjectSyncInput;
  readonly milestones: readonly OrmMilestoneSyncInput[];
  readonly tasks: readonly OrmTaskSyncInput[];
}

export interface WorkContractPayload {
  readonly task_urn: string;
  readonly status: string;
  readonly work_status?: WorkStatus;
  readonly delivery_stage?: DeliveryStage;
  readonly model_tier: string;
  readonly attempts: number;
  readonly evidence_ref?: string | null;
  readonly proof_sha256?: string | null;
  readonly commit_sha?: string | null;
}

export interface OrmPlanSyncResult {
  readonly project_id: number;
  readonly project_code: string;
  readonly milestones_created: number;
  readonly milestones_updated: number;
  readonly tasks_created: number;
  readonly tasks_updated: number;
  readonly dependencies_synced: number;
  readonly total_tasks: number;
}

const WORK_URN_PATTERN = new RegExp(
  '^urn:mw:work:' +
    '([a-z0-9][a-z0-9-]{0,63})/([a-z0-9][a-z0-9-]{0,63}):([a-z0-9][a-z0-9-]{1,63})' +
    '(?::([A-Za-z][A-Za-z0-9_-]{0,63}))?' +
    '(?:/([A-Za-z][A-Za-z0-9_-]{0,63}))?' +
    '(?:#([A-Za-z][A-Za-z0-9_-]{0,63}))?$'
);

export interface ParsedWorkUrn {
  readonly org: string;
  readonly repo: string;
  readonly planId: string;
  readonly waveId?: string;
  readonly taskCode?: string;
  readonly acId?: string;
}

/**
 * Normalize a dotted/punctuated task code (e.g. `M14.01`) into a URN/ORM-safe code (`M14_01`).
 */
export function normalizeWorkCode(rawCode: string): string {
  if (typeof rawCode !== 'string' || rawCode.trim().length === 0) {
    throw new Error('normalizeWorkCode: empty code');
  }
  const normalized = rawCode.trim().replace(/[^A-Za-z0-9_-]/g, '_');
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(normalized)) {
    throw new Error(`normalizeWorkCode: invalid code ${JSON.stringify(rawCode)}`);
  }
  return normalized;
}

function assertUrnSegment(value: string, label: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(value)) {
    throw new Error(`Invalid ${label} segment: ${JSON.stringify(value)}`);
  }
  return value;
}

function assertCodeSegment(value: string, label: string): string {
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value)) {
    throw new Error(`Invalid ${label} segment: ${JSON.stringify(value)}`);
  }
  return value;
}

export function buildWorkUrn(input: {
  readonly org: string;
  readonly repo: string;
  readonly planId: string;
  readonly waveId?: string;
  readonly taskCode?: string;
  readonly acId?: string;
}): string {
  const { org, repo, planId, waveId, taskCode, acId } = input;
  if (taskCode && !waveId) {
    throw new Error('taskCode requires waveId');
  }
  if (acId && !taskCode) {
    throw new Error('acId requires taskCode');
  }
  let urn =
    `urn:mw:work:${assertUrnSegment(org, 'org')}/${assertUrnSegment(repo, 'repo')}:` +
    assertUrnSegment(planId, 'planId');
  if (waveId) {
    urn += `:${assertCodeSegment(normalizeWorkCode(waveId), 'waveId')}`;
    if (taskCode) {
      urn += `/${assertCodeSegment(normalizeWorkCode(taskCode), 'taskCode')}`;
      if (acId) {
        urn += `#${assertCodeSegment(normalizeWorkCode(acId), 'acId')}`;
      }
    }
  }
  return urn;
}

export function parseWorkUrn(raw: string): ParsedWorkUrn | null {
  const match = WORK_URN_PATTERN.exec(raw);
  if (!match) return null;
  const [, org, repo, planId, waveId, taskCode, acId] = match;
  return {
    org,
    repo,
    planId,
    ...(waveId ? { waveId } : {}),
    ...(taskCode ? { taskCode } : {}),
    ...(acId ? { acId } : {}),
  };
}

export function normalizeWorkStatus(raw: string | undefined | null): WorkStatus {
  switch ((raw ?? 'todo').trim().toLowerCase()) {
    case 'backlog':
    case 'draft':
    case 'planned':
      return 'backlog';
    case 'todo':
    case 'open':
    case 'pending':
    case 'ready':
      return 'todo';
    case 'in_progress':
    case 'in-progress':
    case 'doing':
    case 'running':
      return 'in_progress';
    case 'review':
    case 'in_review':
    case 'code_review':
      return 'review';
    case 'blocked':
      return 'blocked';
    case 'done':
    case 'complete':
    case 'completed':
    case 'closed':
      return 'done';
    case 'skipped':
      return 'skipped';
    case 'cancelled':
    case 'canceled':
    case 'archived':
      return 'cancelled';
    default:
      return 'todo';
  }
}

export function workStatusToRoadmapStatus(status: WorkStatus): LegacyRoadmapStatus {
  switch (status) {
    case 'done':
    case 'skipped':
      return 'complete';
    case 'in_progress':
    case 'review':
      return 'in_progress';
    case 'blocked':
      return 'blocked';
    case 'backlog':
    case 'todo':
    case 'cancelled':
      return 'todo';
  }
}

export function workStatusToOrmState(status: WorkStatus): {
  readonly state: 'draft' | 'ready' | 'in_progress' | 'in_review' | 'blocked' | 'closed';
  readonly state_reason?: 'completed' | 'not_planned';
} {
  switch (status) {
    case 'backlog':
      return { state: 'draft' };
    case 'todo':
      return { state: 'ready' };
    case 'in_progress':
      return { state: 'in_progress' };
    case 'review':
      return { state: 'in_review' };
    case 'blocked':
      return { state: 'blocked' };
    case 'done':
      return { state: 'closed', state_reason: 'completed' };
    case 'skipped':
    case 'cancelled':
      return { state: 'closed', state_reason: 'not_planned' };
  }
}

export function workPriorityToOrmPriority(priority?: WorkPriority | null): OrmProjectPriority {
  switch (priority) {
    case 'p0':
      return 'critical';
    case 'p1':
      return 'high';
    case 'p2':
      return 'medium';
    case 'p3':
      return 'low';
    default:
      return 'none';
  }
}

export function ormPriorityToWorkPriority(priority?: string | null): WorkPriority | undefined {
  switch (priority) {
    case 'critical':
      return 'p0';
    case 'high':
      return 'p1';
    case 'medium':
      return 'p2';
    case 'low':
      return 'p3';
    default:
      return undefined;
  }
}

export function normalizeModelTier(tier?: LegacyModelTier | string | null): ModelTier {
  switch ((tier ?? 'standard').toLowerCase()) {
    case 'fast':
    case 'flash':
      return 'fast';
    case 'deep':
    case 'argon':
      return 'deep';
    case 'human':
      return 'human';
    case 'standard':
    case 'neon':
    default:
      return 'standard';
  }
}
