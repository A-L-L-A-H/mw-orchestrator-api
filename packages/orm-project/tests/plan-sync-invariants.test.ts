import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import knex, { type Knex } from 'knex';
import { installAddons } from '@moonwitness/orm';
import { manifest as baseManifest } from '@moonwitness/orm-base';
import {
  exportOrmPlanSyncSnapshot,
  manifest as projectManifest,
  ProjectTask,
  ProjectTaskDependency,
  SYNC_FIELD_OWNER_MATRIX,
  SyncConflictError,
  SyncLog,
  syncPlanBundleToOrm,
  updateTaskWorkContract,
  type ExtendedOrmPlanSyncPayload,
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

function buildSamplePayload(
  overrides: Partial<ExtendedOrmPlanSyncPayload> = {}
): ExtendedOrmPlanSyncPayload {
  return {
    schema_version: '2.0.0',
    project: {
      code: 'roadmap',
      name: 'MoonWitness Roadmap',
      external_ref: 'urn:mw:work:moonwitness/mw-moonwitness:roadmap',
      source_kind: 'roadmap',
      schema_version: '2.0.0',
      target_branch: 'dev',
      adr_file: 'docs/decisions/0001.md',
    },
    milestones: [
      {
        code: 'roadmap:M1',
        name: 'M1 — Foundation',
        external_ref: 'urn:mw:work:moonwitness/mw-moonwitness:roadmap:M1',
        spec_file: 'docs/roadmap/01.md',
        depends_on: [],
        sort_order: 1,
      },
    ],
    tasks: [
      {
        code: 'roadmap.T1',
        display_code: 'T1',
        title: 'Task One',
        parent_code: null,
        milestone_code: 'roadmap:M1',
        external_ref: 'urn:mw:work:moonwitness/mw-moonwitness:roadmap:M1/T1',
        status: 'todo',
        work_status: 'todo',
        delivery_stage: 'local',
        priority: 'p1',
        model_tier: 'fast',
        attempts: 0,
        evidence_ref: null,
        scope_json: {
          owner_files: ['src/a.ts'],
          owner_globs: [],
          verify_commands: ['bun test'],
          spec_ref: 'docs/roadmap/01.md',
        },
        acceptance_criteria: [{ text: 'A works', done: false }],
        depends_on: [],
      },
      {
        code: 'roadmap.T2',
        display_code: 'T2',
        title: 'Task Two',
        parent_code: null,
        milestone_code: 'roadmap:M1',
        external_ref: 'urn:mw:work:moonwitness/mw-moonwitness:roadmap:M1/T2',
        status: 'todo',
        work_status: 'todo',
        delivery_stage: 'local',
        priority: 'p2',
        model_tier: 'standard',
        attempts: 0,
        evidence_ref: null,
        scope_json: {
          owner_files: ['src/b.ts'],
          owner_globs: [],
          verify_commands: ['bun test'],
          spec_ref: 'docs/roadmap/01.md',
        },
        acceptance_criteria: [{ text: 'B works', done: false }],
        depends_on: ['roadmap.T1'],
      },
    ],
    ...overrides,
  };
}

describe('orm-project Sync Invariants I1-I5', () => {
  let db: Knex;

  beforeEach(async () => {
    db = createDatabase();
    await installAddons(db, [baseManifest, projectManifest]);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it('I1: enforces split-authority field-owner matrix across git, brain, and board origins', async () => {
    expect(SYNC_FIELD_OWNER_MATRIX.git).toContain('title');
    expect(SYNC_FIELD_OWNER_MATRIX.brain).toContain('work_status');
    expect(SYNC_FIELD_OWNER_MATRIX.board).toContain('priority');

    await syncPlanBundleToOrm(db, buildSamplePayload({ sync_origin: 'git' }));

    // Brain updates runtime fields (work_status, attempts, model_tier)
    const brainPayload = buildSamplePayload({
      sync_origin: 'brain',
      tasks: buildSamplePayload().tasks.map((t) =>
        t.code === 'roadmap.T1'
          ? {
              ...t,
              title: 'Brain Should Not Overwrite Title',
              work_status: 'in_progress',
              status: 'in_progress',
              attempts: 2,
              model_tier: 'deep',
              priority: 'p0',
            }
          : t
      ),
    });
    await syncPlanBundleToOrm(db, brainPayload);

    const afterBrain = await db(ProjectTask.tableName).where({ code: 'roadmap.T1' }).first();
    expect(afterBrain.title).toBe('Task One'); // git-owned preserved
    expect(afterBrain.work_status).toBe('in_progress'); // brain-owned updated
    expect(afterBrain.attempts).toBe(2);
    expect(afterBrain.model_tier).toBe('deep');
    expect(afterBrain.priority).toBe('high'); // p1 -> high (board-owned preserved)

    // Board updates priority without overwriting git title or brain work_status
    const boardPayload = buildSamplePayload({
      sync_origin: 'board',
      tasks: buildSamplePayload().tasks.map((t) =>
        t.code === 'roadmap.T1'
          ? {
              ...t,
              title: 'Board Cannot Change Title',
              work_status: 'done',
              status: 'done',
              priority: 'p0',
            }
          : t
      ),
    });
    await syncPlanBundleToOrm(db, boardPayload);

    const afterBoard = await db(ProjectTask.tableName).where({ code: 'roadmap.T1' }).first();
    expect(afterBoard.title).toBe('Task One');
    expect(afterBoard.work_status).toBe('in_progress');
    expect(afterBoard.priority).toBe('critical'); // p0 -> critical updated by board
  });

  it('I2: enforces CAS concurrency with SyncConflictError (409) when base_rev mismatches', async () => {
    const first = await syncPlanBundleToOrm(db, buildSamplePayload());
    expect(first.rev).toBeTruthy();

    await expect(
      syncPlanBundleToOrm(db, buildSamplePayload({ base_rev: 'stale-rev-0000' }))
    ).rejects.toBeInstanceOf(SyncConflictError);

    // Matching base_rev succeeds
    const second = await syncPlanBundleToOrm(db, buildSamplePayload({ base_rev: first.rev }));
    expect(second.rev).toBe(first.rev);

    // WorkContract CAS check
    const snap = await exportOrmPlanSyncSnapshot(db, 'roadmap');
    const t1Rev = snap?.tasks.find((t) => t.code === 'roadmap.T1')?.rev;
    expect(t1Rev).toBeTruthy();

    await expect(
      updateTaskWorkContract(db, 'T1', {
        task_urn: 'urn:mw:work:moonwitness/mw-moonwitness:roadmap:M1/T1',
        status: 'done',
        work_status: 'done',
        model_tier: 'standard',
        attempts: 1,
        base_rev: 'wrong-task-rev',
      })
    ).rejects.toBeInstanceOf(SyncConflictError);

    const wcOk = await updateTaskWorkContract(db, 'T1', {
      task_urn: 'urn:mw:work:moonwitness/mw-moonwitness:roadmap:M1/T1',
      status: 'done',
      work_status: 'done',
      model_tier: 'standard',
      attempts: 1,
      base_rev: t1Rev,
    });
    expect(wcOk.updated).toBe(true);
  });

  it('I3: suppresses echo writes from identical sync_origin + rev without bumping write_date', async () => {
    const payload = buildSamplePayload({ sync_origin: 'git' });
    await syncPlanBundleToOrm(db, payload);

    const before = await db(ProjectTask.tableName).where({ code: 'roadmap.T1' }).first();
    const res = await syncPlanBundleToOrm(db, payload);
    const after = await db(ProjectTask.tableName).where({ code: 'roadmap.T1' }).first();

    expect(res.tasks_updated).toBe(0);
    expect(res.skipped_items).toBeGreaterThanOrEqual(2);
    expect(after.write_date).toBe(before.write_date);
  });

  it('I5: soft-marks tombstones on full sync, preserves them in snapshot, never resurrects, and diffs dependencies', async () => {
    const initial = await syncPlanBundleToOrm(db, buildSamplePayload());
    expect(initial.dependencies_added).toBe(1);
    expect(initial.dependencies_removed).toBe(0);

    // Re-sync identical dependencies: 0 added, 0 removed (no delete+reinsert churn)
    const depBefore = await db(ProjectTaskDependency.tableName).first();
    const resync = await syncPlanBundleToOrm(db, buildSamplePayload());
    const depAfter = await db(ProjectTaskDependency.tableName).first();
    expect(resync.dependencies_added).toBe(0);
    expect(resync.dependencies_removed).toBe(0);
    expect(depAfter.id).toBe(depBefore.id);

    // Full sync removing T2 -> T2 is tombstoned, deleted_items recorded in SyncLog
    const reducedPayload = buildSamplePayload({
      sync_mode: 'full',
      tasks: [buildSamplePayload().tasks[0]!],
    });
    const pruned = await syncPlanBundleToOrm(db, reducedPayload);
    expect(pruned.tasks_tombstoned).toBe(1);
    expect(pruned.deleted_items).toBe(1);

    const lastLog = await db(SyncLog.tableName).orderBy('id', 'desc').first();
    expect(lastLog.deleted_items).toBe(1);

    // Snapshot preserves tombstone and excludes T2 from active tasks
    const snap = await exportOrmPlanSyncSnapshot(db, 'roadmap');
    expect(snap?.tasks.map((t) => t.code)).toEqual(['roadmap.T1']);
    expect(snap?.tombstones).toHaveLength(1);
    expect(snap?.tombstones?.[0]?.code).toBe('roadmap.T2');

    // Stale sync containing T2 does NOT resurrect T2
    const stale = await syncPlanBundleToOrm(db, buildSamplePayload());
    expect(stale.skipped_items).toBeGreaterThanOrEqual(1);
    const snapAfterStale = await exportOrmPlanSyncSnapshot(db, 'roadmap');
    expect(snapAfterStale?.tasks.map((t) => t.code)).toEqual(['roadmap.T1']);
    expect(snapAfterStale?.tombstones).toHaveLength(1);
  });
});
