import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import knex, { type Knex } from 'knex';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest, User } from '@moonwitness/orm-base';
import {
  manifest as projectManifest,
  Project,
  ProjectAgentSession,
  ProjectEscalation,
  ProjectTask,
} from '../src/index.js';

describe('@moonwitness/orm-project telemetry models', () => {
  let db: Knex;

  beforeEach(async () => {
    db = knex({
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
    await installAddons(db, [baseManifest, projectManifest]);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it('persists ProjectAgentSession and ProjectEscalation with relational links', async () => {
    const project = await db(Project.tableName).first();
    const task = await db(ProjectTask.tableName).first();
    const company = await db(Company.tableName).first();
    const user = await db(User.tableName).first();

    expect(project).toBeDefined();
    expect(task).toBeDefined();
    expect(company).toBeDefined();
    expect(user).toBeDefined();

    const [sessionId] = await db(ProjectAgentSession.tableName).insert({
      company_id: company.id,
      project_id: project.id,
      task_id: task.id,
      session_key: 'sess-w4-001',
      agent_name: 'w4-mw-api-sdk',
      model_tier: 'standard',
      model_id: 'gemini-2.5-pro',
      status: 'running',
      attempt: 1,
      tokens_in: 1200,
      tokens_out: 450,
      cost_usd: '0.0145',
      pid: 4242,
      host_id: 'dev-host-01',
      started_at: '2026-12-06T14:00:00.000Z',
      heartbeat_at: '2026-12-06T14:05:00.000Z',
      summary: 'Implementing telemetry ORM models',
    });

    const sessionRow = await db(ProjectAgentSession.tableName).where({ id: sessionId }).first();
    expect(sessionRow).toMatchObject({
      session_key: 'sess-w4-001',
      agent_name: 'w4-mw-api-sdk',
      status: 'running',
      tokens_in: 1200,
      tokens_out: 450,
      cost_usd: '0.0145',
    });

    const [escalationId] = await db(ProjectEscalation.tableName).insert({
      company_id: company.id,
      project_id: project.id,
      task_id: task.id,
      session_id: sessionId,
      severity: 'critical',
      reason: 'Stalled for 10m waiting on dependency',
      from_tier: 'fast',
      to_tier: 'deep',
      state: 'open',
    });

    await db(ProjectEscalation.tableName).where({ id: escalationId }).update({
      state: 'resolved',
      decision: 'escalate',
      resolved_by_id: user.id,
      resolved_at: '2026-12-06T14:10:00.000Z',
      resolution_note: 'Upgraded worker to deep tier',
    });

    const escalationRow = await db(ProjectEscalation.tableName).where({ id: escalationId }).first();
    expect(escalationRow).toMatchObject({
      severity: 'critical',
      state: 'resolved',
      decision: 'escalate',
      resolved_by_id: user.id,
      resolution_note: 'Upgraded worker to deep tier',
    });
  });
});
