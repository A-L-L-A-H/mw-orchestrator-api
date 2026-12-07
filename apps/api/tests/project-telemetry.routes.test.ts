import Fastify from 'fastify';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { manifest as baseManifest } from '@moonwitness/orm-base';
import { jobsManifest } from '@moonwitness/jobs';
import { manifest as notificationManifest } from '@moonwitness/orm-notification';
import {
  manifest as projectManifest,
  ProjectAgentSession,
  ProjectEscalation,
  ProjectTask,
} from '@moonwitness/orm-project';
import { projectTelemetryRoutes } from '../src/routes/project-telemetry.routes.js';

describe('project telemetry & board API routes', () => {
  let db: Knex;
  let app: ReturnType<typeof Fastify>;
  let superadminId: number;
  let regularUserId: number;
  let companyAId: number;
  let companyBId: number;

  beforeEach(async () => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await installAddons(db, [baseManifest, jobsManifest, notificationManifest, projectManifest]);

    superadminId = Number((await db('users').where({ login: 'superadmin' }).first('id'))?.id);
    const defaultCompany = await db('companies').orderBy('id', 'asc').first('id');
    companyAId = Number(defaultCompany?.id);

    const insertedCompB = await db('companies')
      .insert({ name: 'Tenant B Corp', currency_id: 1 })
      .returning('id');
    companyBId = Number(
      typeof insertedCompB[0] === 'object' ? insertedCompB[0].id : (insertedCompB[0] as number)
    );

    const partnerIds = await db('partners').insert({ name: 'Reader User' }).returning('id');
    const partnerId =
      typeof partnerIds[0] === 'object' ? partnerIds[0].id : (partnerIds[0] as number);
    const userIds = await db('users')
      .insert({
        login: 'telemetry-reader',
        password: 'test-only-hash',
        partner_id: partnerId,
        role: 'user',
        active: true,
      })
      .returning('id');
    regularUserId = Number(typeof userIds[0] === 'object' ? userIds[0].id : (userIds[0] as number));

    app = Fastify();
    app.decorate('db', db);
    app.addHook('preHandler', async (request) => {
      const authHeader = request.headers['x-test-auth'];
      const companyHeader = request.headers['x-test-company'];
      const companyId = companyHeader ? Number(companyHeader) : companyAId;

      if (authHeader === 'superadmin') {
        request.auth = {
          userId: superadminId,
          role: 'superadmin',
          companyId,
          groupPermissions: [],
        };
      } else if (authHeader === 'user') {
        request.auth = {
          userId: regularUserId,
          role: 'user',
          companyId,
          groupPermissions: [
            {
              model_name: 'project.project',
              read: true,
              create: false,
              write: false,
              unlink: false,
            },
            {
              model_name: 'project.agent_session',
              read: true,
              create: false,
              write: false,
              unlink: false,
            },
            {
              model_name: 'project.escalation',
              read: true,
              create: false,
              write: false,
              unlink: false,
            },
          ],
        };
      }
    });
    await app.register(projectTelemetryRoutes);
    await app.ready();
  }, 20000);

  afterEach(async () => {
    if (app) await app.close();
    await db.destroy();
  });

  it('enforces RBAC on telemetry ingest, board read, and escalation resolve', async () => {
    const unauth = await app.inject({
      method: 'POST',
      url: '/api/projects/moonwitness/telemetry',
      payload: {
        session_key: 'sess-unauth',
        agent_name: 'worker-1',
        status: 'running',
      },
    });
    expect(unauth.statusCode).toBe(401);

    const forbiddenIngest = await app.inject({
      method: 'POST',
      url: '/api/projects/moonwitness/telemetry',
      headers: { 'x-test-auth': 'user' },
      payload: {
        session_key: 'sess-forbidden',
        agent_name: 'worker-1',
        status: 'running',
      },
    });
    expect(forbiddenIngest.statusCode).toBe(403);

    const allowedBoard = await app.inject({
      method: 'GET',
      url: '/api/projects/moonwitness/board',
      headers: { 'x-test-auth': 'user' },
    });
    expect(allowedBoard.statusCode).toBe(200);
    const boardJson = allowedBoard.json();
    expect(boardJson.success).toBe(true);
    expect(boardJson.data.project.code).toBe('moonwitness');
    expect(Array.isArray(boardJson.data.tasks)).toBe(true);
  });

  it('ingests telemetry with secret redaction, Idempotency-Key dedupe, escalation notification, and zero heartbeat audit spam', async () => {
    // 1. Heartbeat-only event should NOT write audit_logs
    const auditBefore = Number((await db('audit_logs').count({ count: '*' }).first())?.count ?? 0);
    const hbRes = await app.inject({
      method: 'POST',
      url: '/api/projects/moonwitness/telemetry',
      headers: { 'x-test-auth': 'superadmin' },
      payload: {
        session_key: 'sess-hb-1',
        task_code: 'moonwitness.T01',
        agent_name: 'w4-worker',
        model_tier: 'standard',
        model_id: 'gemini-2.5-pro',
        status: 'running',
        tokens_in: 500,
        tokens_out: 120,
        cost_usd: 0.0042,
        summary: 'Working with Bearer secret_token_12345678 and sk-abcdefghijklmnop',
      },
    });
    expect(hbRes.statusCode).toBe(200);
    const hbBody = hbRes.json();
    expect(hbBody.success).toBe(true);
    expect(hbBody.deduplicated).toBe(false);
    expect(hbBody.data.sessions_upserted).toBe(1);
    expect(hbBody.data.escalations_created).toBe(0);

    const session = await db(ProjectAgentSession.tableName)
      .where({ session_key: 'sess-hb-1' })
      .first();
    expect(session.summary).not.toContain('secret_token_12345678');
    expect(session.summary).not.toContain('sk-abcdefghijklmnop');
    expect(session.summary).toContain('[REDACTED]');

    const auditAfterHb = Number((await db('audit_logs').count({ count: '*' }).first())?.count ?? 0);
    expect(auditAfterHb).toBe(auditBefore);

    // 2. Escalation event WITH Idempotency-Key creates escalation + audit_log + notification
    const escPayload = {
      session_key: 'sess-hb-1',
      task_code: 'moonwitness.T01',
      agent_name: 'w4-worker',
      model_tier: 'standard',
      status: 'stalled',
      escalation: {
        severity: 'critical',
        reason: 'Stuck on build with token=supersecret12345',
        from_tier: 'standard',
        to_tier: 'deep',
      },
    };
    const escRes1 = await app.inject({
      method: 'POST',
      url: '/api/projects/moonwitness/telemetry',
      headers: {
        'x-test-auth': 'superadmin',
        'idempotency-key': 'idem-esc-001',
      },
      payload: escPayload,
    });
    expect(escRes1.statusCode).toBe(200);
    const escBody1 = escRes1.json();
    expect(escBody1.deduplicated).toBe(false);
    expect(escBody1.data.escalations_created).toBe(1);

    // Replay with same Idempotency-Key -> deduplicated, no second escalation
    const escRes2 = await app.inject({
      method: 'POST',
      url: '/api/projects/moonwitness/telemetry',
      headers: {
        'x-test-auth': 'superadmin',
        'idempotency-key': 'idem-esc-001',
      },
      payload: escPayload,
    });
    expect(escRes2.statusCode).toBe(200);
    expect(escRes2.json().deduplicated).toBe(true);

    const escalations = await db(ProjectEscalation.tableName);
    expect(escalations).toHaveLength(1);
    expect(escalations[0].reason).toContain('[REDACTED]');
    expect(escalations[0].reason).not.toContain('supersecret12345');

    const auditAfterEsc = Number(
      (await db('audit_logs').count({ count: '*' }).first())?.count ?? 0
    );
    expect(auditAfterEsc).toBe(auditBefore + 1);

    const outbox = await db('outbox_events');
    expect(outbox.length).toBeGreaterThanOrEqual(1);
  });

  it('rejects cross-tenant session hijack and escalation resolution, and resolves validly without touching task spec', async () => {
    // Seed session + escalation in Company A
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/projects/moonwitness/telemetry',
      headers: { 'x-test-auth': 'superadmin', 'x-test-company': String(companyAId) },
      payload: {
        session_key: 'sess-tenant-a',
        task_code: 'moonwitness.T01',
        agent_name: 'tenant-a-agent',
        status: 'stalled',
        escalation: {
          severity: 'warn',
          reason: 'Needs operator decision',
          from_tier: 'fast',
          to_tier: 'standard',
        },
      },
    });
    expect(createRes.statusCode).toBe(200);
    const escalationId = createRes.json().data.escalation_ids[0] as number;

    // Cross-tenant ingest with same session_key from Company B -> 403
    const crossIngest = await app.inject({
      method: 'POST',
      url: '/api/projects/moonwitness/telemetry',
      headers: { 'x-test-auth': 'superadmin', 'x-test-company': String(companyBId) },
      payload: {
        session_key: 'sess-tenant-a',
        agent_name: 'tenant-b-attacker',
        status: 'running',
      },
    });
    expect(crossIngest.statusCode).toBe(403);

    // Cross-tenant resolve from Company B -> 403
    const crossResolve = await app.inject({
      method: 'POST',
      url: `/api/projects/escalations/${escalationId}/resolve`,
      headers: { 'x-test-auth': 'superadmin', 'x-test-company': String(companyBId) },
      payload: { state: 'resolved', decision: 'retry' },
    });
    expect(crossResolve.statusCode).toBe(403);

    // Invalid state enum -> 400
    const badState = await app.inject({
      method: 'POST',
      url: `/api/projects/escalations/${escalationId}/resolve`,
      headers: { 'x-test-auth': 'superadmin', 'x-test-company': String(companyAId) },
      payload: { state: 'open', decision: 'retry' },
    });
    expect(badState.statusCode).toBe(400);

    // Valid resolve in Company A -> 200, writes audit_log, does NOT alter task spec
    const taskBefore = await db(ProjectTask.tableName).where({ code: 'moonwitness.T01' }).first();
    const resolveRes = await app.inject({
      method: 'POST',
      url: `/api/projects/escalations/${escalationId}/resolve`,
      headers: { 'x-test-auth': 'superadmin', 'x-test-company': String(companyAId) },
      payload: {
        state: 'resolved',
        decision: 'escalate',
        resolution_note: 'Promoted to standard tier',
      },
    });
    expect(resolveRes.statusCode).toBe(200);
    const resolvedBody = resolveRes.json();
    expect(resolvedBody.success).toBe(true);
    expect(resolvedBody.data.state).toBe('resolved');
    expect(resolvedBody.data.decision).toBe('escalate');
    expect(resolvedBody.data.resolution_note).toBe('Promoted to standard tier');

    const taskAfter = await db(ProjectTask.tableName).where({ code: 'moonwitness.T01' }).first();
    expect(taskAfter.title).toBe(taskBefore.title);
    expect(taskAfter.body).toBe(taskBefore.body);

    // Hydrated /board includes sessions & escalations for Company A, but NOT for Company B
    const boardA = await app.inject({
      method: 'GET',
      url: '/api/projects/moonwitness/board',
      headers: { 'x-test-auth': 'superadmin', 'x-test-company': String(companyAId) },
    });
    expect(boardA.statusCode).toBe(200);
    expect(boardA.json().data.sessions).toHaveLength(1);
    expect(boardA.json().data.escalations).toHaveLength(1);

    const boardB = await app.inject({
      method: 'GET',
      url: '/api/projects/moonwitness/board',
      headers: { 'x-test-auth': 'superadmin', 'x-test-company': String(companyBId) },
    });
    expect(boardB.statusCode).toBe(200);
    expect(boardB.json().data.sessions).toHaveLength(0);
    expect(boardB.json().data.escalations).toHaveLength(0);
  });
});
