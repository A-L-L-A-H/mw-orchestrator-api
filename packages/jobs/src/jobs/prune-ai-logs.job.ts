import type { Knex } from 'knex';
import { registerJobHandler, type JobContext } from '../runtime.js';

export const PRUNE_AI_LOGS_JOB = 'ai.gateway.prune_logs';
export const DEFAULT_AI_LOG_RETENTION_DAYS = 30;

interface PruneAiLogsPayload {
  readonly companyId?: number;
}

/**
 * Daily retention sweep for gateway routing telemetry. Billing fields in `ai_usage_events` are
 * never removed: only the request digest is cleared once it ages out. The job is safe to rerun —
 * every deletion is keyed by age, so the second pass simply deletes nothing.
 */
export function createPruneAiLogsHandler(db: Knex) {
  return {
    name: PRUNE_AI_LOGS_JOB,
    version: 1,
    parse(payload: unknown): PruneAiLogsPayload {
      if (payload === undefined || payload === null) return {};
      if (typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('Prune AI logs payload must be an object');
      }
      const candidate = payload as Record<string, unknown>;
      if (candidate.companyId !== undefined) {
        if (
          typeof candidate.companyId !== 'number' ||
          !Number.isInteger(candidate.companyId) ||
          candidate.companyId <= 0
        ) {
          throw new Error('companyId must be a positive integer');
        }
        return { companyId: candidate.companyId };
      }
      return {};
    },
    async run(payload: PruneAiLogsPayload, context: JobContext) {
      if (context.signal.aborted) throw new Error('AI log pruning was cancelled');
      const now = Date.now();
      const settingsQuery = db('ai_gateway_settings').select('company_id', 'retention_days');
      if (payload.companyId !== undefined) settingsQuery.where({ company_id: payload.companyId });
      const settings = await settingsQuery;

      // Companies without an explicit setting still get the documented 30-day default. A company
      // with logs or usage digests but no settings row must not be silently retained forever.
      const logCompanyIds = await db('ai_request_logs').distinct('company_id').pluck('company_id');
      const usageCompanyIds = await db('ai_usage_events')
        .whereNotNull('request_digest')
        .distinct('company_id')
        .pluck('company_id');
      const byCompany = new Map<number, number>();
      for (const row of settings) {
        const days = Number(row.retention_days ?? DEFAULT_AI_LOG_RETENTION_DAYS);
        byCompany.set(
          Number(row.company_id),
          Number.isFinite(days) && days >= 1 ? days : DEFAULT_AI_LOG_RETENTION_DAYS
        );
      }
      for (const id of [...logCompanyIds, ...usageCompanyIds]) {
        if (!byCompany.has(Number(id))) byCompany.set(Number(id), DEFAULT_AI_LOG_RETENTION_DAYS);
      }

      let deletedLogs = 0;
      let prunedDigests = 0;
      for (const [companyId, retentionDays] of byCompany) {
        if (payload.companyId !== undefined && payload.companyId !== companyId) continue;
        const cutoff = new Date(now - retentionDays * 24 * 60 * 60 * 1000).toISOString();
        deletedLogs += await db('ai_request_logs')
          .where({ company_id: companyId })
          .where('created_at', '<', cutoff)
          .delete();
        prunedDigests += await db('ai_usage_events')
          .where({ company_id: companyId })
          .where('created_at', '<', cutoff)
          .whereNotNull('request_digest')
          .update({ request_digest: null });
      }
      return { deletedLogs, prunedDigests, companies: byCompany.size };
    },
  };
}

export function registerPruneAiLogsJob(db: Knex): () => void {
  return registerJobHandler(createPruneAiLogsHandler(db));
}
