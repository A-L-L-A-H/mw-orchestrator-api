import type { Knex } from 'knex';
import {
  createWorkflowIdempotencyKey,
  startWorkflow,
  WorkflowError,
  type StartWorkflowInput,
  type WorkflowRole,
} from '@moonwitness/orm-workflow';
import { redactSensitiveText } from './coolify-driver.js';

/**
 * PaaS mutation kinds that can require approval.
 */
export type PaasMutationKind =
  'deploy' | 'start' | 'stop' | 'restart' | 'env_upsert' | 'delete' | 'backup_restore';

/**
 * Input for requesting a PaaS approval.
 */
export interface PaasApprovalRequestInput {
  readonly connectorId: number;
  readonly workloadId: number;
  readonly externalId: string;
  readonly companyId: number | null;
  readonly action: PaasMutationKind;
  readonly environment: 'development' | 'staging' | 'production';
  readonly requestedBy: number;
  readonly idempotencyKey: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

/**
 * Decision result from the approval gate.
 */
export interface PaasApprovalDecision {
  readonly requiresApproval: boolean;
  readonly reason: string;
  readonly approvalId?: number;
  readonly workflowInstanceId?: number;
  readonly reference: string;
}

/**
 * Status of a PaaS approval request.
 */
export type PaasApprovalStatus = 'pending' | 'approved' | 'rejected' | 'executed' | 'expired';

/**
 * Result of looking up an approval status.
 */
export interface PaasApprovalLookup {
  readonly reference: string;
  readonly status: PaasApprovalStatus;
  readonly workflowInstanceId: number;
  readonly currentState: string;
  readonly action: PaasMutationKind;
  readonly requestedBy: number;
  readonly companyId: number | null;
  readonly connectorId: number;
  readonly workloadId: number;
  readonly externalId: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly decidedAt?: string;
  readonly decidedBy?: number;
  readonly executedAt?: string;
}

/**
 * Filter options for listing pending approvals.
 */
export interface ListPendingApprovalsFilters {
  readonly companyId?: number | null;
  readonly connectorId?: number;
  readonly action?: PaasMutationKind;
  readonly environment?: 'development' | 'staging' | 'production';
  readonly limit?: number;
  readonly offset?: number;
}

/**
 * Workflow definition code for PaaS approvals.
 */
const PAAS_APPROVAL_WORKFLOW_CODE = 'paas.mutation_approval';

/**
 * PaaS metadata persisted inside a workflow instance's definition snapshot.
 */
interface PaasApprovalMetadata {
  readonly connectorId: number;
  readonly workloadId: number;
  readonly externalId: string;
  readonly companyId: number | null;
  readonly action: PaasMutationKind;
  readonly environment: string;
  readonly requestedBy: number;
  readonly payload: Readonly<Record<string, unknown>>;
}

function readPaasApprovalMetadata(raw: unknown): PaasApprovalMetadata | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  if (
    typeof candidate.connectorId !== 'number' ||
    typeof candidate.workloadId !== 'number' ||
    typeof candidate.externalId !== 'string' ||
    typeof candidate.requestedBy !== 'number' ||
    typeof candidate.environment !== 'string' ||
    typeof candidate.action !== 'string'
  ) {
    return null;
  }
  const payload =
    candidate.payload && typeof candidate.payload === 'object' && !Array.isArray(candidate.payload)
      ? (candidate.payload as Record<string, unknown>)
      : {};
  return {
    connectorId: candidate.connectorId,
    workloadId: candidate.workloadId,
    externalId: candidate.externalId,
    companyId: typeof candidate.companyId === 'number' ? candidate.companyId : null,
    action: candidate.action as PaasMutationKind,
    environment: candidate.environment,
    requestedBy: candidate.requestedBy,
    payload,
  };
}

/**
 * Resource model used for PaaS approval workflow instances.
 */
const PAAS_APPROVAL_RESOURCE_MODEL = 'paas.workload';

/**
 * Pure decision function: determines if a mutation requires approval.
 *
 * Rules (per ADR 0009):
 * - Destructive actions (stop, restart, delete, env_upsert that overwrites, backup_restore) REQUIRE approval.
 * - deploy and env_upsert REQUIRE approval when environment === 'production'.
 * - Non-production start / deploy do NOT require approval.
 *
 * @param input - The mutation context
 * @returns Approval decision with reason and reference
 */
export function requiresApproval(input: {
  readonly action: PaasMutationKind;
  readonly environment: 'development' | 'staging' | 'production';
  readonly isEnvOverwrite?: boolean;
}): PaasApprovalDecision {
  const { action, environment, isEnvOverwrite = false } = input;

  // Destructive actions always require approval
  const destructiveActions: readonly PaasMutationKind[] = [
    'stop',
    'restart',
    'delete',
    'backup_restore',
  ];
  if (destructiveActions.includes(action)) {
    return {
      requiresApproval: true,
      reason: `Action '${action}' is a destructive mutation and requires approval.`,
      reference: `paas-approval-${action}-${environment}`,
    };
  }

  // env_upsert that overwrites is destructive
  if (action === 'env_upsert' && isEnvOverwrite) {
    return {
      requiresApproval: true,
      reason: 'Environment variable upsert overwrites existing values and requires approval.',
      reference: `paas-approval-env_upsert-overwrite-${environment}`,
    };
  }

  // Production deploy requires approval
  if (action === 'deploy' && environment === 'production') {
    return {
      requiresApproval: true,
      reason: 'Production deployment requires approval.',
      reference: `paas-approval-deploy-production`,
    };
  }

  // Production env_upsert requires approval
  if (action === 'env_upsert' && environment === 'production') {
    return {
      requiresApproval: true,
      reason: 'Production environment variable change requires approval.',
      reference: `paas-approval-env_upsert-production`,
    };
  }

  // Non-production start/deploy/env_upsert (non-overwrite) do not require approval
  return {
    requiresApproval: false,
    reason: `Action '${action}' in '${environment}' environment does not require approval.`,
    reference: `paas-approval-not-required-${action}-${environment}`,
  };
}

/**
 * Creates a redacted payload summary for storage.
 * Never stores plaintext secret values.
 *
 * @param payload - The original mutation payload
 * @returns Redacted summary safe for persistence
 */
function createRedactedPayload(
  payload: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>> {
  const redacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (typeof value === 'string') {
      redacted[key] = redactSensitiveText(value);
    } else if (typeof value === 'object' && value !== null) {
      redacted[key] = '[REDACTED_OBJECT]';
    } else {
      redacted[key] = value;
    }
  }
  return redacted;
}

/**
 * Persists a PaaS approval request through @moonwitness/orm-workflow.
 * Idempotent: the same idempotencyKey will NOT create a duplicate approval request.
 * Stores a REDACTED payload summary - NEVER the secret env values.
 *
 * @param input - The approval request input
 * @param deps - Dependencies (db, actor role)
 * @returns Approval decision with reference
 */
export async function requestPaasApproval(
  input: PaasApprovalRequestInput,
  deps: {
    readonly db: Knex;
    readonly role: WorkflowRole;
  }
): Promise<PaasApprovalDecision> {
  const decision = requiresApproval({
    action: input.action,
    environment: input.environment,
    // Check if env_upsert is an overwrite from the payload
    isEnvOverwrite:
      input.action === 'env_upsert' &&
      'overwrite' in input.payload &&
      input.payload.overwrite === true,
  });

  if (!decision.requiresApproval) {
    return decision;
  }

  // Use orm-workflow to create an approval workflow instance
  // The idempotency key is scoped to the workflow start
  const workflowIdempotencyKey = createWorkflowIdempotencyKey();

  const startInput: StartWorkflowInput = {
    code: PAAS_APPROVAL_WORKFLOW_CODE,
    companyId: input.companyId ?? 0, // 0 for system-level if no company
    actorId: input.requestedBy,
    role: deps.role,
    resourceModel: PAAS_APPROVAL_RESOURCE_MODEL,
    resourceId: input.workloadId,
    idempotencyKey: workflowIdempotencyKey,
  };

  try {
    const instance = await startWorkflow(deps.db, startInput);

    // Store the PaaS-specific metadata in the workflow instance's definition_snapshot
    // We'll also need to store the approval-specific data. Since workflow_instances
    // doesn't have a direct payload field, we encode it in definition_snapshot.
    const snapshot = {
      paasMetadata: {
        connectorId: input.connectorId,
        workloadId: input.workloadId,
        externalId: input.externalId,
        companyId: input.companyId,
        action: input.action,
        environment: input.environment,
        requestedBy: input.requestedBy,
        payload: createRedactedPayload(input.payload),
      },
    };

    await deps
      .db('workflow_instances')
      .where({ id: instance.id })
      .update({ definition_snapshot: JSON.stringify(snapshot) });

    return {
      ...decision,
      approvalId: instance.id,
      workflowInstanceId: instance.id,
      reference: `paas-approval-${instance.id}`,
    };
  } catch (error) {
    if (error instanceof WorkflowError && error.code === 'IDEMPOTENCY_CONFLICT') {
      // Idempotent retry: find the existing instance
      const priorEvent = await deps
        .db('workflow_events')
        .where({ idempotency_key: `start:${workflowIdempotencyKey}` })
        .first('instance_id');
      if (priorEvent) {
        const existing = await deps
          .db('workflow_instances')
          .where({ id: priorEvent.instance_id })
          .first();
        if (existing) {
          return {
            ...decision,
            approvalId: existing.id,
            workflowInstanceId: existing.id,
            reference: `paas-approval-${existing.id}`,
          };
        }
      }
    }
    throw error;
  }
}

/**
 * Looks up the current state of a PaaS approval request by reference.
 *
 * @param reference - The approval reference (e.g., 'paas-approval-123')
 * @param deps - Dependencies (db)
 * @returns Approval lookup result or null if not found
 */
export async function getPaasApprovalStatus(
  reference: string,
  deps: { readonly db: Knex }
): Promise<PaasApprovalLookup | null> {
  const match = reference.match(/^paas-approval-(\d+)$/);
  if (!match) return null;
  const instanceId = Number(match[1]);

  const instance = await deps
    .db('workflow_instances as wi')
    .leftJoin('workflow_definitions as wd', 'wd.id', 'wi.definition_id')
    .where({ 'wi.id': instanceId })
    .first(
      'wi.id',
      'wi.definition_id',
      'wi.definition_version',
      'wi.definition_snapshot',
      'wi.company_id',
      'wi.resource_model',
      'wi.resource_id',
      'wi.started_by_id',
      'wi.current_state',
      'wi.status',
      'wi.revision',
      'wi.due_at',
      'wi.completed_at',
      'wd.code as definition_code'
    );

  if (!instance || instance.definition_code !== PAAS_APPROVAL_WORKFLOW_CODE) {
    return null;
  }

  let snapshot: { paasMetadata?: unknown } = {};
  try {
    snapshot = JSON.parse(instance.definition_snapshot ?? '{}');
  } catch {
    // Ignore parse errors
  }

  const metadata = readPaasApprovalMetadata(snapshot.paasMetadata);
  if (!metadata) return null;

  // Type assertion for metadata since snapshot is dynamically parsed
  const typedMetadata = metadata as {
    readonly connectorId: number;
    readonly workloadId: number;
    readonly externalId: string;
    readonly companyId: number | null;
    readonly action: PaasMutationKind;
    readonly environment: string;
    readonly requestedBy: number;
    readonly payload: Readonly<Record<string, unknown>>;
  };

  // Get the latest approval decision if any
  const approval = await deps
    .db('workflow_approvals')
    .where({ instance_id: instanceId })
    .orderBy('decided_at', 'desc')
    .first('decision', 'actor_id', 'decided_at');

  let status: PaasApprovalStatus = 'pending';
  if (instance.status === 'completed' && instance.current_state === 'approved') {
    status = approval?.decision === 'approved' ? 'approved' : 'rejected';
  } else if (instance.status === 'rejected') {
    status = 'rejected';
  } else if (instance.status === 'timed_out' || instance.status === 'cancelled') {
    status = 'expired';
  }

  // Check if already executed (we track this via a special event or by checking if action_log has an entry)
  const executedEvent = await deps
    .db('workflow_events')
    .where({ instance_id: instanceId, action: 'execute' })
    .first();
  if (executedEvent) {
    status = 'executed';
  }

  return {
    reference,
    status,
    workflowInstanceId: instance.id,
    currentState: instance.current_state,
    action: typedMetadata.action,
    requestedBy: typedMetadata.requestedBy,
    companyId: typedMetadata.companyId,
    connectorId: typedMetadata.connectorId,
    workloadId: typedMetadata.workloadId,
    externalId: typedMetadata.externalId,
    payload: typedMetadata.payload,
    decidedAt: approval?.decided_at,
    decidedBy: approval?.actor_id,
    executedAt: executedEvent?.created_at,
  };
}

/**
 * Lists pending PaaS approvals for an operator.
 *
 * @param deps - Dependencies (db)
 * @param filters - Optional filters
 * @returns Array of pending approval lookups
 */
export async function listPendingPaasApprovals(
  deps: { readonly db: Knex },
  filters: ListPendingApprovalsFilters = {}
): Promise<readonly PaasApprovalLookup[]> {
  const { companyId, connectorId, action, environment, limit = 50, offset = 0 } = filters;

  let query = deps
    .db('workflow_instances as wi')
    .leftJoin('workflow_definitions as wd', 'wd.id', 'wi.definition_id')
    .where({ 'wd.code': PAAS_APPROVAL_WORKFLOW_CODE })
    .whereIn('wi.status', ['active'])
    .whereIn('wi.current_state', ['pending', 'under_review']);

  if (companyId !== undefined) {
    query = query.where({ 'wi.company_id': companyId });
  }

  const instances = await query
    .orderBy('wi.create_date', 'desc')
    .limit(limit)
    .offset(offset)
    .select(
      'wi.id',
      'wi.definition_snapshot',
      'wi.company_id',
      'wi.resource_id',
      'wi.started_by_id',
      'wi.current_state',
      'wi.status',
      'wi.create_date'
    );

  const results: PaasApprovalLookup[] = [];
  for (const instance of instances) {
    const snapshot = JSON.parse(instance.definition_snapshot ?? '{}') as {
      paasMetadata?: unknown;
    };
    const metadata = readPaasApprovalMetadata(snapshot.paasMetadata);
    if (!metadata) continue;

    if (connectorId !== undefined && metadata.connectorId !== connectorId) continue;
    if (action !== undefined && metadata.action !== action) continue;
    if (environment !== undefined && metadata.environment !== environment) continue;

    const approval = await deps
      .db('workflow_approvals')
      .where({ instance_id: instance.id })
      .orderBy('decided_at', 'desc')
      .first('decision', 'actor_id', 'decided_at');

    let status: PaasApprovalStatus = 'pending';
    if (instance.status === 'completed' && instance.current_state === 'approved') {
      status = approval?.decision === 'approved' ? 'approved' : 'rejected';
    } else if (instance.status === 'rejected') {
      status = 'rejected';
    } else if (instance.status === 'timed_out' || instance.status === 'cancelled') {
      status = 'expired';
    }

    const executedEvent = await deps
      .db('workflow_events')
      .where({ instance_id: instance.id, action: 'execute' })
      .first();
    if (executedEvent) {
      status = 'executed';
    }

    if (status === 'pending') {
      results.push({
        reference: `paas-approval-${instance.id}`,
        status,
        workflowInstanceId: instance.id,
        currentState: instance.current_state,
        action: metadata.action,
        requestedBy: metadata.requestedBy,
        companyId: metadata.companyId,
        connectorId: metadata.connectorId,
        workloadId: metadata.workloadId,
        externalId: metadata.externalId,
        payload: metadata.payload,
        decidedAt: approval?.decided_at,
        decidedBy: approval?.actor_id,
      });
    }
  }

  return results;
}
