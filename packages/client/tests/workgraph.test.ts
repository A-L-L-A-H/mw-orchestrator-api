import { describe, expect, it, vi } from 'vitest';
import {
  MemoryStorage,
  MoonWitnessClient,
  getProjectBoard,
  ingestAgentTelemetry,
  resolveProjectEscalation,
} from '../src/index.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('@moonwitness/client WorkGraph SDK', () => {
  it('calls plan-sync, work-contract, board, telemetry (with Idempotency-Key), and escalation resolve endpoints', async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; body?: unknown }> = [];
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url, method: init?.method ?? 'GET', headers, body });

      if (url.endsWith('/api/projects/moonwitness/board')) {
        return jsonResponse({
          success: true,
          data: {
            project: {
              id: 1,
              name: 'MoonWitness',
              code: 'moonwitness',
              external_ref: null,
              source_kind: 'manual',
              target_branch: 'dev',
              description: null,
              is_active: true,
              is_archived: false,
            },
            milestones: [],
            tasks: [],
            dependencies: [],
            sessions: [],
            escalations: [],
          },
        });
      }
      if (url.endsWith('/api/projects/moonwitness/telemetry')) {
        return jsonResponse({
          success: true,
          deduplicated: false,
          data: {
            sessions_upserted: 1,
            escalations_created: 0,
            session_ids: [10],
            escalation_ids: [],
          },
        });
      }
      if (url.endsWith('/api/projects/escalations/7/resolve')) {
        return jsonResponse({
          success: true,
          data: {
            id: 7,
            company_id: 1,
            project_id: 1,
            task_id: 2,
            session_id: 10,
            severity: 'critical',
            reason: 'Stalled',
            from_tier: 'fast',
            to_tier: 'deep',
            state: 'resolved',
            decision: 'escalate',
            resolved_by_id: 1,
            resolved_at: '2026-12-06T14:00:00.000Z',
            resolution_note: 'Approved',
          },
        });
      }
      if (url.endsWith('/api/projects/moonwitness/plan-sync')) {
        return jsonResponse({
          success: true,
          data: {
            project_id: 1,
            project_code: 'moonwitness',
            milestones_created: 1,
            milestones_updated: 0,
            tasks_created: 1,
            tasks_updated: 0,
            dependencies_synced: 0,
            total_tasks: 1,
            rev: 'rev-1',
          },
        });
      }
      if (url.endsWith('/api/projects/tasks/moonwitness.T01/work-contract')) {
        return jsonResponse({
          success: true,
          data: {
            task_id: 1,
            code: 'moonwitness.T01',
            status: 'done',
            work_status: 'done',
            attempts: 1,
          },
        });
      }
      return jsonResponse({ success: false, error: 'Not found' }, 404);
    });

    const client = new MoonWitnessClient({
      baseUrl: 'https://api.moonwitness.local',
      storage: new MemoryStorage(),
      fetch: fetchMock,
    });

    const board = await client.getProjectBoard('moonwitness');
    expect(board.project.code).toBe('moonwitness');

    const telemetry = await client.ingestAgentTelemetry(
      'moonwitness',
      { session_key: 'sess-1', agent_name: 'worker-1', status: 'running' },
      { idempotencyKey: 'idem-123' }
    );
    expect(telemetry.deduplicated).toBe(false);
    expect(telemetry.data.sessions_upserted).toBe(1);
    expect(calls[1]?.headers.get('Idempotency-Key')).toBe('idem-123');

    const resolved = await client.resolveProjectEscalation(7, {
      state: 'resolved',
      decision: 'escalate',
      resolution_note: 'Approved',
    });
    expect(resolved.state).toBe('resolved');
    expect(resolved.decision).toBe('escalate');

    const syncRes = await client.syncProjectPlan('moonwitness', {
      project: {
        code: 'moonwitness',
        name: 'MoonWitness',
        external_ref: 'urn:mw:work:moonwitness',
      },
      milestones: [],
      tasks: [],
    });
    expect(syncRes.project_code).toBe('moonwitness');
    expect(syncRes.milestones_created).toBe(1);
    expect(syncRes.tasks_created).toBe(1);
    expect(syncRes.rev).toBe('rev-1');

    const contractRes = await client.updateTaskWorkContract('moonwitness.T01', {
      task_urn: 'urn:mw:work:moonwitness/T01',
      status: 'done',
      model_tier: 'standard',
      attempts: 1,
    });
    expect(contractRes.code).toBe('moonwitness.T01');

    // Also verify standalone functions work with the same HttpClient
    const board2 = await getProjectBoard(client, 'moonwitness');
    expect(board2.project.id).toBe(1);
    const tel2 = await ingestAgentTelemetry(client, 'moonwitness', {
      session_key: 'sess-2',
      agent_name: 'worker-2',
      status: 'completed',
    });
    expect(tel2.data.sessions_upserted).toBe(1);
    const res2 = await resolveProjectEscalation(client, 7, { state: 'dismissed' });
    expect(res2.id).toBe(7);
  });
});
