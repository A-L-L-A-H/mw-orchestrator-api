import { describe, it, expect } from 'vitest';
import { requiresApproval, type PaasMutationKind } from '../src/paas/approvals.js';
import {
  assertApprovalSatisfied,
  isProtectedSelfViolation,
  PaasApprovalGateError,
  type GuardedWorkload,
} from '../src/paas/approval-gate.js';
import type {
  PaasApprovalDecision,
  PaasApprovalLookup,
  PaasApprovalStatus,
} from '../src/paas/approvals.js';

const APPROVAL_ACTIONS: readonly PaasMutationKind[] = [
  'deploy',
  'start',
  'stop',
  'restart',
  'env_upsert',
  'delete',
  'backup_restore',
];

function lookup(overrides: Partial<PaasApprovalLookup> = {}): PaasApprovalLookup {
  return {
    reference: 'paas-approval-1',
    status: 'approved',
    workflowInstanceId: 1,
    currentState: 'approved',
    action: 'stop',
    requestedBy: 7,
    companyId: 3,
    connectorId: 11,
    workloadId: 21,
    externalId: 'ext-1',
    payload: {},
    ...overrides,
  };
}

function approvedDecision(overrides: Partial<PaasApprovalDecision> = {}): PaasApprovalDecision {
  return {
    requiresApproval: true,
    reason: 'test',
    reference: 'paas-approval-1',
    ...overrides,
  };
}

describe('M18.12 / requiresApproval truth table', () => {
  it('always requires approval for destructive actions in every environment', () => {
    for (const action of ['stop', 'restart', 'delete', 'backup_restore'] as const) {
      for (const environment of ['development', 'staging', 'production'] as const) {
        const decision = requiresApproval({ action, environment });
        expect(decision.requiresApproval, `${action} in ${environment}`).toBe(true);
      }
    }
  });

  it('requires approval for production deploy but not development/staging deploy', () => {
    expect(requiresApproval({ action: 'deploy', environment: 'production' }).requiresApproval).toBe(
      true
    );
    expect(requiresApproval({ action: 'deploy', environment: 'staging' }).requiresApproval).toBe(
      false
    );
    expect(
      requiresApproval({ action: 'deploy', environment: 'development' }).requiresApproval
    ).toBe(false);
  });

  it('requires approval for env_upsert overwrite in any environment', () => {
    for (const environment of ['development', 'staging', 'production'] as const) {
      expect(
        requiresApproval({ action: 'env_upsert', environment, isEnvOverwrite: true })
          .requiresApproval,
        `overwrite in ${environment}`
      ).toBe(true);
    }
  });

  it('requires approval for production env_upsert even without overwrite', () => {
    expect(
      requiresApproval({ action: 'env_upsert', environment: 'production', isEnvOverwrite: false })
        .requiresApproval
    ).toBe(true);
    expect(
      requiresApproval({ action: 'env_upsert', environment: 'development', isEnvOverwrite: false })
        .requiresApproval
    ).toBe(false);
  });

  it('does not require approval for non-production start', () => {
    expect(requiresApproval({ action: 'start', environment: 'development' }).requiresApproval).toBe(
      false
    );
    expect(requiresApproval({ action: 'start', environment: 'staging' }).requiresApproval).toBe(
      false
    );
  });

  it('always returns a non-empty reason and reference for every action/environment pair', () => {
    for (const action of APPROVAL_ACTIONS) {
      for (const environment of ['development', 'staging', 'production'] as const) {
        const decision = requiresApproval({ action, environment });
        expect(decision.reason.length).toBeGreaterThan(0);
        expect(decision.reference.length).toBeGreaterThan(0);
      }
    }
  });
});

describe('M18.12 / isProtectedSelfViolation', () => {
  it('flags stop on a protected workload', () => {
    const workload: GuardedWorkload = { protected_self: true };
    expect(isProtectedSelfViolation(workload, 'stop')).toBe(true);
  });

  it('flags stop on a protected workload stored as 1 (SQLite boolean)', () => {
    const workload: GuardedWorkload = { protected_self: 1 };
    expect(isProtectedSelfViolation(workload, 'stop')).toBe(true);
  });

  it('does NOT flag stop on an unprotected workload', () => {
    expect(isProtectedSelfViolation({ protected_self: false }, 'stop')).toBe(false);
    expect(isProtectedSelfViolation({ protected_self: 0 }, 'stop')).toBe(false);
  });

  it('does NOT flag non-stop actions on a protected workload', () => {
    const workload: GuardedWorkload = { protected_self: true };
    for (const action of ['deploy', 'start', 'restart'] as const) {
      expect(isProtectedSelfViolation(workload, action), action).toBe(false);
    }
  });
});

describe('M18.12 / assertApprovalSatisfied', () => {
  it('passes when approval is not required', () => {
    expect(() =>
      assertApprovalSatisfied(
        approvedDecision({ requiresApproval: false }),
        lookup({ status: 'pending' })
      )
    ).not.toThrow();
  });

  it('rejects when the approval is not approved', () => {
    const statuses: readonly PaasApprovalStatus[] = ['pending', 'rejected', 'expired'];
    for (const status of statuses) {
      expect(() => assertApprovalSatisfied(approvedDecision(), lookup({ status })), status).toThrow(
        PaasApprovalGateError
      );
    }
  });

  it('rejects with 409 when the approval was already executed', () => {
    let caught: unknown;
    try {
      assertApprovalSatisfied(approvedDecision(), lookup({ status: 'executed' }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PaasApprovalGateError);
    expect((caught as PaasApprovalGateError).code).toBe('APPROVAL_ALREADY_EXECUTED');
    expect((caught as PaasApprovalGateError).statusCode).toBe(409);
  });

  it('rejects with a 409-mappable error when not approved', () => {
    let caught: unknown;
    try {
      assertApprovalSatisfied(approvedDecision(), lookup({ status: 'pending' }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PaasApprovalGateError);
    expect((caught as PaasApprovalGateError).code).toBe('APPROVAL_NOT_APPROVED');
    expect((caught as PaasApprovalGateError).statusCode).toBe(409);
  });

  it('passes when the approval is approved and not yet executed', () => {
    expect(() =>
      assertApprovalSatisfied(approvedDecision(), lookup({ status: 'approved' }))
    ).not.toThrow();
  });
});

describe('M18.12 / approval gate error mapping', () => {
  it('exposes distinct status codes for each gate failure class', () => {
    const codes = [
      ['APPROVAL_NOT_FOUND', 404],
      ['APPROVAL_NOT_APPROVED', 409],
      ['APPROVAL_ALREADY_EXECUTED', 409],
      ['PROTECTED_SELF_VIOLATION', 409],
      ['TENANT_MISMATCH', 403],
      ['WORKLOAD_NOT_FOUND', 404],
      ['CONNECTOR_NOT_FOUND', 400],
      ['DRIVER_NOT_FOUND', 400],
      ['UNSUPPORTED_ACTION', 400],
    ] as const;
    for (const [code, statusCode] of codes) {
      const error = new PaasApprovalGateError('test', code, statusCode);
      expect(error.code).toBe(code);
      expect(error.statusCode).toBe(statusCode);
      expect(error.name).toBe('PaasApprovalGateError');
    }
  });
});
