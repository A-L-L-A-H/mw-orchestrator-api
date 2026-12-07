import type { Knex } from 'knex';
import {
  PaasDriverError,
  type PaasControlAction,
  type PaasDriverRegistry,
  type PaasWorkloadKind,
} from './driver.js';
import {
  getPaasApprovalStatus,
  type PaasApprovalDecision,
  type PaasApprovalLookup,
  type PaasMutationKind,
} from './approvals.js';
import {
  recordPaasActionLog,
  resolveConnectorCredential,
  validateConnectorEgress,
  type StoredConnectorRow,
  type StoredWorkloadRow,
} from './service.js';
import type { PaasEnvConfig } from './config.js';
import { redactSensitiveText } from './coolify-driver.js';

/**
 * Error codes emitted by the approval gate.
 */
export type PaasApprovalErrorCode =
  | 'APPROVAL_NOT_FOUND'
  | 'APPROVAL_NOT_APPROVED'
  | 'APPROVAL_ALREADY_EXECUTED'
  | 'PROTECTED_SELF_VIOLATION'
  | 'TENANT_MISMATCH'
  | 'WORKLOAD_NOT_FOUND'
  | 'CONNECTOR_NOT_FOUND'
  | 'DRIVER_NOT_FOUND'
  | 'UNSUPPORTED_ACTION';

/**
 * Typed error thrown by the approval gate.
 * The `statusCode` can be mapped directly to an HTTP response.
 */
export class PaasApprovalGateError extends Error {
  constructor(
    message: string,
    readonly code: PaasApprovalErrorCode,
    readonly statusCode: number
  ) {
    super(message);
    this.name = 'PaasApprovalGateError';
  }
}

/**
 * Result of executing an approved PaaS mutation.
 */
export interface ApprovedMutationResult {
  readonly reference: string;
  readonly action: PaasMutationKind;
  readonly accepted: boolean;
  readonly message: string;
  readonly externalRef: string | null;
  readonly executedAt: string;
}

/**
 * Options for executing an approved PaaS mutation.
 */
export interface ApprovedMutationOptions {
  readonly reference: string;
  readonly db: Knex;
  readonly drivers: PaasDriverRegistry;
  readonly config: PaasEnvConfig;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: typeof fetch;
  readonly actorLogin: string;
  readonly approvedBy?: number;
}

/**
 * Workload shape used by the protected_self predicate.
 */
export interface GuardedWorkload {
  readonly protected_self: boolean | number;
}

/**
 * Determines if a workload action violates the protected_self anti-lockout guard.
 * The guard prevents stopping a workload tagged as protected_self.
 *
 * @param workload - The workload to check
 * @param action - The requested action
 * @returns True if the action is guarded
 */
export function isProtectedSelfViolation(
  workload: GuardedWorkload,
  action: PaasMutationKind
): boolean {
  const protectedSelf = workload.protected_self === true || workload.protected_self === 1;
  return protectedSelf && action === 'stop';
}

/**
 * Asserts that an approval is in a state where execution is allowed.
 * Throws a typed error when approval is not satisfied.
 *
 * @param decision - The original approval decision
 * @param status - The current approval status
 * @throws PaasApprovalGateError when approval is not satisfied
 */
export function assertApprovalSatisfied(
  decision: PaasApprovalDecision,
  status: PaasApprovalLookup
): void {
  if (!decision.requiresApproval) return; // No approval needed
  if (status.status === 'executed') {
    throw new PaasApprovalGateError(
      `Approval ${status.reference} was already executed.`,
      'APPROVAL_ALREADY_EXECUTED',
      409
    );
  }
  if (status.status !== 'approved') {
    throw new PaasApprovalGateError(
      `Approval ${status.reference} is not approved (status: ${status.status}).`,
      'APPROVAL_NOT_APPROVED',
      409
    );
  }
}

/**
 * Executes a PaaS mutation AFTER approval has been granted.
 * Fail-closed: validates approval state, protected_self guard, and tenant scoping
 * before executing the mutation via the driver registry.
 *
 * @param options - Execution options
 * @returns Execution result
 * @throws PaasApprovalGateError on any validation failure
 */
export async function executeApprovedPaasMutation(
  options: ApprovedMutationOptions
): Promise<ApprovedMutationResult> {
  const { reference, db, drivers, config, environment, actorLogin } = options;

  // Look up approval by reference - fail closed if not found
  const status = await getPaasApprovalStatus(reference, { db });
  if (!status) {
    throw new PaasApprovalGateError(`Approval ${reference} not found.`, 'APPROVAL_NOT_FOUND', 404);
  }

  // Verify approval is satisfied (approved, not already executed)
  const decision: PaasApprovalDecision = {
    requiresApproval: true,
    reason: 'Execution requires an approved PaaS approval.',
    reference,
  };
  assertApprovalSatisfied(decision, status);

  // Load workload and re-verify guards at execution time
  const workload = await db('paas_workloads')
    .where({ id: status.workloadId })
    .first<StoredWorkloadRow>();
  if (!workload) {
    throw new PaasApprovalGateError(
      `Workload ${status.workloadId} not found.`,
      'WORKLOAD_NOT_FOUND',
      404
    );
  }

  // RE-VERIFY protected_self guard at execution time (approval cannot bypass this)
  if (isProtectedSelfViolation(workload, status.action)) {
    const reason = `Refused to stop protected workload '${workload.name}' (anti-self-lockout guard active).`;
    await recordPaasActionLog(db, {
      connectorId: Number(workload.connector_id),
      workloadId: Number(workload.id),
      companyId: workload.company_id,
      actorLogin,
      action: status.action as 'stop',
      outcome: 'rejected',
      summary: reason,
    });
    throw new PaasApprovalGateError(reason, 'PROTECTED_SELF_VIOLATION', 409);
  }

  // RE-VERIFY tenant scoping: workload's company must match approval's company
  const workloadCompany = workload.company_id === null ? null : Number(workload.company_id);
  const approvalCompany = status.companyId === null ? null : Number(status.companyId);
  if (workloadCompany !== approvalCompany) {
    throw new PaasApprovalGateError(
      `Workload company scope mismatch: approval belongs to company ${String(status.companyId)}, workload belongs to company ${String(workload.company_id)}.`,
      'TENANT_MISMATCH',
      403
    );
  }

  // Load connector
  const connector = await db('paas_connectors')
    .where({ id: workload.connector_id })
    .first<StoredConnectorRow>();
  if (!connector || !(connector.enabled === true || connector.enabled === 1)) {
    throw new PaasApprovalGateError(
      `Connector for workload ${status.workloadId} is missing or disabled.`,
      'CONNECTOR_NOT_FOUND',
      400
    );
  }

  const driver = drivers.get(connector.driver);
  if (!driver) {
    throw new PaasApprovalGateError(
      `No registered driver for '${connector.driver}'.`,
      'DRIVER_NOT_FOUND',
      400
    );
  }

  // Check if action is supported
  const controlActions: readonly PaasMutationKind[] = ['deploy', 'start', 'stop', 'restart'];
  if (!controlActions.includes(status.action)) {
    throw new PaasApprovalGateError(
      `Action '${status.action}' is not supported by the approval execution gate.`,
      'UNSUPPORTED_ACTION',
      400
    );
  }

  const action = status.action as PaasControlAction;
  const fetchImpl = options.fetchImpl ?? fetch;

  try {
    const baseUrl = validateConnectorEgress(connector, config);
    const credential = await resolveConnectorCredential(connector, environment);

    // Execute mutation via the same driver path used by existing routes
    const result = await driver.executeAction(
      { baseUrl, credential, timeoutMs: config.timeoutMs, fetchImpl },
      {
        externalUuid: workload.external_uuid,
        externalKind: workload.external_kind as PaasWorkloadKind,
      },
      action,
      { force: false }
    );

    // Record result to action log with redacted summary
    await recordPaasActionLog(db, {
      connectorId: Number(connector.id),
      workloadId: Number(workload.id),
      companyId: workload.company_id,
      actorLogin,
      action,
      outcome: result.accepted ? 'succeeded' : 'failed',
      externalRef: result.externalRef,
      summary: redactSensitiveText(result.message),
    });

    // Mark approval as executed (idempotency marker)
    await db('workflow_events').insert({
      instance_id: status.workflowInstanceId,
      sequence: 999999,
      actor_id: options.approvedBy ?? null,
      action: 'execute',
      from_state: status.currentState,
      to_state: 'executed',
      revision: 999999,
      idempotency_key: `paas-approval-execute-${reference}`,
      comment: `Executed by ${actorLogin}`,
      payload: null,
      created_at: new Date().toISOString(),
    });

    return {
      reference,
      action: status.action,
      accepted: result.accepted,
      message: redactSensitiveText(result.message),
      externalRef: result.externalRef,
      executedAt: new Date().toISOString(),
    };
  } catch (error) {
    if (error instanceof PaasApprovalGateError) throw error;

    const safeError = redactSensitiveText(
      error instanceof Error
        ? error.message
        : error instanceof PaasDriverError
          ? error.message
          : 'Mutation execution failed'
    );
    await recordPaasActionLog(db, {
      connectorId: Number(connector.id),
      workloadId: Number(workload.id),
      companyId: workload.company_id,
      actorLogin,
      action,
      outcome: 'failed',
      summary: safeError,
    });
    throw error;
  }
}
