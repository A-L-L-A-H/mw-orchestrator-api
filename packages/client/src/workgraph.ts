import type { HttpClient } from './repository.js';

export type WorkGraphModelTier =
  'fast' | 'standard' | 'deep' | 'human' | 'flash' | 'neon' | 'argon';

export type WorkGraphAgentSessionStatus =
  'queued' | 'running' | 'waiting' | 'stalled' | 'errored' | 'completed' | 'failed' | 'cancelled';

export type WorkGraphEscalationSeverity = 'info' | 'warn' | 'critical';
export type WorkGraphEscalationState = 'open' | 'acknowledged' | 'resolved' | 'dismissed';
export type WorkGraphEscalationDecision = 'retry' | 'escalate' | 'block' | 'reassign' | 'dismiss';

export interface ProjectPlanSyncRequest {
  schema_version?: string;
  sync_origin?: 'git' | 'brain' | 'board';
  sync_mode?: 'incremental' | 'full';
  prune_missing?: boolean;
  base_rev?: string;
  project: {
    code: string;
    name: string;
    external_ref: string;
    source_kind?: string;
    schema_version?: string;
    target_branch?: string;
    description?: string;
  };
  milestones: Array<{
    code: string;
    name: string;
    external_ref?: string;
    sort_order?: number;
    description?: string;
    state?: string;
  }>;
  tasks: Array<{
    code: string;
    display_code?: string;
    title: string;
    parent_code?: string | null;
    milestone_code?: string | null;
    external_ref: string;
    status: string;
    work_status?: string;
    delivery_stage?: string;
    priority?: string;
    model_tier?: WorkGraphModelTier;
    risk_tier?: string;
    attempts?: number;
    scope_json: Record<string, unknown>;
    acceptance_criteria: Array<{ text: string; done: boolean }>;
    depends_on: string[];
  }>;
}

export interface ProjectPlanSyncResponse {
  project_id: number;
  project_code: string;
  milestones_created: number;
  milestones_updated: number;
  tasks_created: number;
  tasks_updated: number;
  dependencies_synced: number;
  total_tasks: number;
  rev: string;
  sync_origin?: 'git' | 'brain' | 'board';
  tasks_tombstoned?: number;
  deleted_items?: number;
  skipped_items?: number;
  dependencies_added?: number;
  dependencies_removed?: number;
}

export interface TaskWorkContractRequest {
  task_urn: string;
  status: string;
  model_tier: string;
  attempts: number;
  sync_origin?: 'git' | 'brain' | 'board';
  base_rev?: string;
  delivery_stage?: string;
  evidence_ref?: string | null;
  proof_sha256?: string | null;
  commit_sha?: string | null;
}

export interface TaskWorkContractResponse {
  task_id: number;
  code: string;
  status: string;
  work_status: string;
  attempts: number;
  runtime_rev?: string;
}

export interface ProjectBoardProject {
  id: number;
  name: string;
  code: string | null;
  external_ref: string | null;
  source_kind: string | null;
  target_branch: string | null;
  description: string | null;
  is_active: boolean | number;
  is_archived: boolean | number;
}

export interface ProjectBoardMilestone {
  id: number;
  project_id: number;
  code: string | null;
  title: string;
  state: string;
  due_on: string | null;
}

export interface ProjectBoardTask {
  id: number;
  project_id: number;
  milestone_id: number | null;
  parent_task_id: number | null;
  number: number;
  code: string | null;
  display_code: string | null;
  external_ref: string | null;
  title: string;
  body: string | null;
  type: string;
  state: string;
  work_status: string | null;
  delivery_stage: string | null;
  model_tier: WorkGraphModelTier | null;
  risk_tier: string | null;
  priority: string;
  attempts: number;
  position: number;
  evidence_ref: string | null;
  proof_sha256: string | null;
  commit_sha: string | null;
}

export interface ProjectBoardDependency {
  id: number;
  task_id: number;
  depends_on_task_id: number;
  kind: 'hard' | 'soft' | 'blocks';
}

export interface ProjectBoardAgentSession {
  id: number;
  company_id: number | null;
  project_id: number;
  task_id: number | null;
  session_key: string;
  parent_session_key: string | null;
  agent_name: string;
  model_tier: WorkGraphModelTier | null;
  model_id: string | null;
  status: WorkGraphAgentSessionStatus;
  attempt: number;
  tokens_in: number;
  tokens_out: number;
  cost_usd: string;
  pid: number | null;
  host_id: string | null;
  started_at: string | null;
  heartbeat_at: string | null;
  ended_at: string | null;
  summary: string | null;
}

export interface ProjectBoardEscalation {
  id: number;
  company_id: number | null;
  project_id: number;
  task_id: number | null;
  session_id: number | null;
  severity: WorkGraphEscalationSeverity;
  reason: string;
  from_tier: WorkGraphModelTier | null;
  to_tier: WorkGraphModelTier | null;
  state: WorkGraphEscalationState;
  decision: WorkGraphEscalationDecision | null;
  resolved_by_id: number | null;
  resolved_at: string | null;
  resolution_note: string | null;
}

export interface ProjectBoardSnapshot {
  project: ProjectBoardProject;
  milestones: ProjectBoardMilestone[];
  tasks: ProjectBoardTask[];
  dependencies: ProjectBoardDependency[];
  sessions: ProjectBoardAgentSession[];
  escalations: ProjectBoardEscalation[];
}

export interface AgentTelemetryEventPayload {
  session_key: string;
  parent_session_key?: string | null;
  task_code?: string | null;
  agent_name: string;
  model_tier?: WorkGraphModelTier | null;
  model_id?: string | null;
  status: WorkGraphAgentSessionStatus;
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
  escalation?: {
    severity: WorkGraphEscalationSeverity;
    reason: string;
    from_tier?: WorkGraphModelTier | null;
    to_tier?: WorkGraphModelTier | null;
  } | null;
}

export interface AgentTelemetryIngestResponse {
  sessions_upserted: number;
  escalations_created: number;
  session_ids: number[];
  escalation_ids: number[];
}

export interface ResolveProjectEscalationRequest {
  state: 'acknowledged' | 'resolved' | 'dismissed';
  decision?: WorkGraphEscalationDecision | null;
  resolution_note?: string | null;
}

interface ApiEnvelope<T> {
  success: boolean;
  data: T;
  deduplicated?: boolean;
}

export type ProjectPlanSyncSnapshot = ProjectPlanSyncRequest & {
  rev: string;
  tombstones: Array<{
    kind: 'task' | 'milestone';
    code: string;
    external_ref: string;
    deleted_at: string;
  }>;
};

export async function getProjectPlanSync(
  http: HttpClient,
  projectCode: string
): Promise<ProjectPlanSyncSnapshot> {
  const res = await http.request<ApiEnvelope<ProjectPlanSyncSnapshot>>(
    `/api/projects/${encodeURIComponent(projectCode)}/plan-sync`,
    { method: 'GET' }
  );
  return res.data;
}

export async function syncProjectPlan(
  http: HttpClient,
  projectCode: string,
  payload: ProjectPlanSyncRequest
): Promise<ProjectPlanSyncResponse> {
  const res = await http.request<ApiEnvelope<ProjectPlanSyncResponse>>(
    `/api/projects/${encodeURIComponent(projectCode)}/plan-sync`,
    { method: 'POST', body: payload }
  );
  return res.data;
}

export async function updateTaskWorkContract(
  http: HttpClient,
  taskCode: string,
  payload: TaskWorkContractRequest
): Promise<TaskWorkContractResponse> {
  const res = await http.request<ApiEnvelope<TaskWorkContractResponse>>(
    `/api/projects/tasks/${encodeURIComponent(taskCode)}/work-contract`,
    { method: 'POST', body: payload }
  );
  return res.data;
}

export async function getProjectBoard(
  http: HttpClient,
  projectCode: string
): Promise<ProjectBoardSnapshot> {
  const res = await http.request<ApiEnvelope<ProjectBoardSnapshot>>(
    `/api/projects/${encodeURIComponent(projectCode)}/board`,
    { method: 'GET' }
  );
  return res.data;
}

export async function ingestAgentTelemetry(
  http: HttpClient,
  projectCode: string,
  payload: AgentTelemetryEventPayload | { events: AgentTelemetryEventPayload[] },
  options?: { idempotencyKey?: string }
): Promise<{ deduplicated: boolean; data: AgentTelemetryIngestResponse }> {
  const headers: Record<string, string> = {};
  if (options?.idempotencyKey) {
    headers['Idempotency-Key'] = options.idempotencyKey;
  }
  const res = await http.request<ApiEnvelope<AgentTelemetryIngestResponse>>(
    `/api/projects/${encodeURIComponent(projectCode)}/telemetry`,
    { method: 'POST', body: payload, headers }
  );
  return { deduplicated: Boolean(res.deduplicated), data: res.data };
}

export async function resolveProjectEscalation(
  http: HttpClient,
  escalationId: number,
  payload: ResolveProjectEscalationRequest
): Promise<ProjectBoardEscalation> {
  const res = await http.request<ApiEnvelope<ProjectBoardEscalation>>(
    `/api/projects/escalations/${encodeURIComponent(String(escalationId))}/resolve`,
    { method: 'POST', body: payload }
  );
  return res.data;
}
