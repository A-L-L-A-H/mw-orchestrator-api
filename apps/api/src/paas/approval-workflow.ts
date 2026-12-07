import type { Knex } from 'knex';

/**
 * Workflow definition for PaaS production/destructive mutation approvals.
 *
 * The shape mirrors the API-owned `research.review` seed so a single install path
 * governs every workflow this app owns. `requireDifferentActor` is set so an
 * operator can never approve their own destructive production change.
 */
const paasApprovalWorkflow = {
  startState: 'pending',
  startRoles: ['user', 'superadmin'],
  timeoutMinutes: 1440,
  resourceModels: ['paas.workload'],
  transitions: [
    {
      action: 'approve',
      from: 'pending',
      to: 'approved',
      roles: ['user', 'superadmin'],
      requireDifferentActor: true,
    },
    {
      action: 'reject',
      from: 'pending',
      to: 'rejected',
      roles: ['user', 'superadmin'],
      requireDifferentActor: true,
    },
  ],
} as const;

/**
 * Idempotently installs the `paas.mutation_approval` workflow definition.
 *
 * Mirrors {@link ensureResearchReviewWorkflow}: a transaction plus an advisory lock
 * on PostgreSQL, a contract-equality assertion on any previously installed row, and a
 * single insert. A drifted definition throws instead of silently diverging, because a
 * changed transition graph would invalidate in-flight approvals.
 */
export async function ensurePaasApprovalWorkflow(db: Knex): Promise<void> {
  const code = 'paas.mutation_approval';
  const config = JSON.stringify(paasApprovalWorkflow);
  await db.transaction(async (trx) => {
    if (trx.client.config.client === 'pg') {
      await trx.raw('select pg_advisory_xact_lock(?, hashtext(?))', [
        1297564239,
        'moonwitness.workflow.paas-approval.install',
      ]);
    }
    const latest = await trx('workflow_definitions')
      .where({ code, enabled: true })
      .orderBy('version', 'desc')
      .forUpdate()
      .first('version', 'config');
    if (latest && (Number(latest.version) !== 1 || String(latest.config) !== config)) {
      throw new Error(
        'The selected paas.mutation_approval workflow definition differs from the API contract'
      );
    }
    const existing = await trx('workflow_definitions')
      .where({ code, version: 1 })
      .first('config', 'enabled');
    if (existing) {
      if (
        String(existing.config) !== config ||
        (existing.enabled !== true && existing.enabled !== 1 && existing.enabled !== '1')
      ) {
        throw new Error(
          'The installed paas.mutation_approval workflow definition differs from the API contract'
        );
      }
      return;
    }
    await trx('workflow_definitions').insert({
      code,
      version: 1,
      name: 'PaaS mutation approval',
      config,
      enabled: true,
    });
  });
}
