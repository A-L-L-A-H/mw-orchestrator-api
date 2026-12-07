import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import knex, { type Knex } from 'knex';
import { installAddons } from '@moonwitness/orm';
import { manifest as baseManifest } from '@moonwitness/orm-base';
import type { OrmPlanSyncPayload } from '@moonwitness/types';
import {
  backfillProjectCompanyId,
  exportOrmPlanSyncSnapshot,
  manifest as projectManifest,
  Project,
  ProjectTask,
  ProjectTaskDependency,
  SyncLog,
  syncPlanBundleToOrm,
  updateTaskWorkContract,
} from '../src/index.js';

function createDatabase(): Knex {
  return knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: {
      afterCreate(
        connection: { pragma(sql: string): unknown },
        done: (error: Error | null, connection: unknown) => void
      ) {
        connection.pragma('foreign_keys = ON');
        done(null, connection);
      },
    },
  });
}

function samplePayload(statusOverride = 'todo'): OrmPlanSyncPayload {
  return {
    schema_version: '2.0.0',
    project: {
      code: 'roadmap',
      name: 'MoonWitness Master Delivery Roadmap',
      external_ref: 'urn:mw:work:moonwitness/mw-moonwitness:roadmap',
      source_kind: 'roadmap',
      schema_version: '2.0.0',
      target_branch: 'dev',
      adr_file: 'docs/decisions/0001-platform-contracts.md',
    },
    milestones: [
      {
        code: 'roadmap:M14',
        name: 'M14 — AI Gateway & Magpie Integration',
        external_ref: 'urn:mw:work:moonwitness/mw-moonwitness:roadmap:M14',
        spec_file: 'docs/roadmap/15-ai-gateway-magpie.md',
        depends_on: [],
        sort_order: 1,
      },
    ],
    tasks: [
      {
        code: 'roadmap.M14_01',
        display_code: 'M14.01',
        title: 'AI Gateway: Magpie backup format parser',
        parent_code: null,
        milestone_code: 'roadmap:M14',
        external_ref: 'urn:mw:work:moonwitness/mw-moonwitness:roadmap:M14/M14_01',
        status: 'done',
        work_status: 'done',
        delivery_stage: 'verified_dev',
        priority: 'p0',
        model_tier: 'standard',
        risk_tier: 'R2',
        attempts: 1,
        evidence_ref: 'docs/roadmap/evidence/M14.01.md',
        scope_json: {
          owner_files: ['packages/ai-routing/src/magpie-backup.ts'],
          owner_globs: [],
          verify_commands: ['bun test packages/ai-routing/tests/magpie-backup.test.ts'],
          spec_ref: 'docs/roadmap/15-ai-gateway-magpie.md',
        },
        acceptance_criteria: [{ text: 'Parser handles v1/v2 backup', done: true }],
        depends_on: [],
      },
      {
        code: 'roadmap.M14_02',
        display_code: 'M14.02',
        title: 'AI Gateway: Seat and Strategy registry',
        parent_code: null,
        milestone_code: 'roadmap:M14',
        external_ref: 'urn:mw:work:moonwitness/mw-moonwitness:roadmap:M14/M14_02',
        status: statusOverride,
        work_status: statusOverride as 'todo' | 'in_progress',
        delivery_stage: 'local',
        priority: 'p1',
        model_tier: 'fast',
        risk_tier: 'R1',
        attempts: 0,
        evidence_ref: null,
        scope_json: {
          owner_files: ['packages/ai-routing/src/strategies/seat.ts'],
          owner_globs: [],
          verify_commands: ['bun test packages/ai-routing/tests/strategies.test.ts'],
          spec_ref: 'docs/roadmap/15-ai-gateway-magpie.md',
        },
        acceptance_criteria: [{ text: 'Registry exports applyStrategy', done: false }],
        depends_on: ['roadmap.M14_01'],
      },
    ],
  };
}

describe('orm-project WorkGraph plan-sync service', () => {
  let db: Knex;

  beforeEach(async () => {
    db = createDatabase();
    await installAddons(db, [baseManifest, projectManifest]);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it('upserts plan, milestones, tasks, and DAG dependencies idempotently while preserving human fields', async () => {
    const payload = samplePayload('todo');
    const first = await syncPlanBundleToOrm(db, payload);
    expect(first.milestones_created).toBe(1);
    expect(first.tasks_created).toBe(2);
    expect(first.dependencies_synced).toBe(1);

    // Simulate human edits (logged_hours + is_pinned) on M14_02
    await db(ProjectTask.tableName)
      .where({ code: 'roadmap.M14_02' })
      .update({ logged_hours: 6, is_pinned: true });

    const second = await syncPlanBundleToOrm(db, samplePayload('in_progress'));
    expect(second.milestones_created).toBe(0);
    expect(second.milestones_updated).toBe(1);
    expect(second.tasks_created).toBe(0);
    expect(second.tasks_updated).toBe(2);

    const task2 = await db(ProjectTask.tableName).where({ code: 'roadmap.M14_02' }).first();
    expect(task2.work_status).toBe('in_progress');
    expect(task2.state).toBe('in_progress');
    expect(task2.logged_hours).toBe(6);
    expect(Boolean(task2.is_pinned)).toBe(true);

    const deps = await db(ProjectTaskDependency.tableName).where({ task_id: task2.id });
    expect(deps).toHaveLength(1);

    const logs = await db(SyncLog.tableName).where({ project_id: first.project_id });
    expect(logs).toHaveLength(2);
  });

  it('exports deterministic snapshot and applies work-contract updates', async () => {
    const payload = samplePayload('todo');
    await syncPlanBundleToOrm(db, payload);

    const wc = await updateTaskWorkContract(db, 'M14.02', {
      task_urn: 'urn:mw:work:moonwitness/mw-moonwitness:roadmap:M14/M14_02',
      status: 'done',
      work_status: 'done',
      delivery_stage: 'verified_dev',
      model_tier: 'standard',
      attempts: 1,
      evidence_ref: 'docs/roadmap/evidence/M14.02.md',
      commit_sha: 'abcdef1234567890',
    });
    expect(wc.updated).toBe(true);
    expect(wc.work_status).toBe('done');

    const snapshot = await exportOrmPlanSyncSnapshot(db, 'roadmap');
    expect(snapshot).not.toBeNull();
    expect(snapshot!.project.code).toBe('roadmap');
    expect(snapshot!.tasks).toHaveLength(2);
    expect(snapshot!.tasks[1]!.work_status).toBe('done');
    expect(snapshot!.tasks[1]!.evidence_ref).toBe('docs/roadmap/evidence/M14.02.md');
    expect(snapshot!.tasks[1]!.depends_on).toEqual(['roadmap.M14_01']);
  });

  it('persists execution_policy_json on project update, exports proof_sha256, sets write_uid, and supports company_id backfill', async () => {
    const initial = samplePayload('todo');
    await syncPlanBundleToOrm(db, initial);

    // Backfill null company_id rows to company 1
    const backfilled = await backfillProjectCompanyId(db, 1);
    expect(backfilled.projects_updated).toBeGreaterThanOrEqual(1);
    expect(backfilled.tasks_updated).toBeGreaterThanOrEqual(2);

    // Update existing project with execution_policy
    const updatedPayload: OrmPlanSyncPayload = {
      ...samplePayload('in_progress'),
      project: {
        ...initial.project,
        execution_policy: {
          max_attempts_per_task: 5,
          default_model_tier: 'standard',
          escalation_chain: ['fast', 'standard', 'deep'],
          require_clean_scope: true,
          auto_commit: false,
        },
      },
    };
    await syncPlanBundleToOrm(db, updatedPayload, { companyId: 1 });
    const projectRow = await db(Project.tableName).where({ code: 'roadmap' }).first();
    expect(projectRow.company_id).toBe(1);
    expect(JSON.parse(projectRow.execution_policy_json).max_attempts_per_task).toBe(5);

    const proofHex = 'a'.repeat(64);
    const superadminId = Number((await db('users').where({ login: 'superadmin' }).first('id'))?.id);
    await updateTaskWorkContract(
      db,
      'M14.02',
      {
        task_urn: 'urn:mw:work:moonwitness/mw-moonwitness:roadmap:M14/M14_02',
        status: 'done',
        work_status: 'done',
        delivery_stage: 'verified_dev',
        model_tier: 'standard',
        attempts: 2,
        proof_sha256: proofHex,
      },
      { authorId: superadminId, companyId: 1 }
    );

    const taskRow = await db(ProjectTask.tableName).where({ code: 'roadmap.M14_02' }).first();
    expect(taskRow.write_uid).toBe(superadminId);
    expect(taskRow.proof_sha256).toBe(proofHex);

    const snapshot = await exportOrmPlanSyncSnapshot(db, 'roadmap', { companyId: 1 });
    expect(snapshot).not.toBeNull();
    expect(snapshot!.tasks[1]!.proof_sha256).toBe(proofHex);

    const wrongCompanySnapshot = await exportOrmPlanSyncSnapshot(db, 'roadmap', { companyId: 999 });
    expect(wrongCompanySnapshot).toBeNull();
  });
});
