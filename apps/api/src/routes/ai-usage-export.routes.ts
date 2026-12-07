import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { noStore } from '../http/headers.js';

/**
 * CSV export of one company's gateway usage for a billing period.
 *
 * The export is the artefact an operator sends to a customer, so it must be reproducible: the same
 * rows produce the same bytes, and every amount is a plain integer with no locale formatting. A
 * thousands separator would make a spreadsheet parse the number as text.
 *
 * `request_digest`, key hashes and prompt contents are deliberately absent. The digest proves a
 * prompt was seen, not what it said, and has no place in a bill.
 */

const HEADERS = [
  'request_id',
  'created_at',
  'api_key_prefix',
  'provider_code',
  'model',
  'prompt_tokens',
  'completion_tokens',
  'cost_micros',
  'outcome',
] as const;

interface ExportQuery {
  from?: string;
  to?: string;
}

/** RFC 4180 quoting: wrap when the value contains a comma, quote, CR or LF. */
function cell(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function requireCompany(request: FastifyRequest, reply: FastifyReply): number | null {
  if (!request.auth) {
    reply.code(401).send({ success: false, error: 'Authentication required' });
    return null;
  }
  const companyId = request.auth.companyId;
  if (companyId === undefined) {
    reply.code(403).send({ success: false, error: 'A company context is required' });
    return null;
  }
  return companyId;
}

function parseDate(value: unknown, field: string): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) throw new Error(`${field} must be an ISO-8601 date`);
  return new Date(parsed).toISOString();
}

export const aiUsageExportRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get<{ Querystring: ExportQuery }>(
    '/api/ai/gateway/usage/export.csv',
    async (request, reply) => {
      noStore(reply);
      const companyId = requireCompany(request, reply);
      if (companyId === null) return reply;

      let from: string | null;
      let to: string | null;
      try {
        from = parseDate(request.query.from, 'from');
        to = parseDate(request.query.to, 'to');
      } catch (error) {
        return reply.code(400).send({ success: false, error: (error as Error).message });
      }

      const query = fastify
        .db('ai_usage_events')
        .leftJoin('ai_api_keys', 'ai_usage_events.api_key_id', 'ai_api_keys.id')
        .where('ai_usage_events.company_id', companyId)
        .select(
          'ai_usage_events.request_id',
          'ai_usage_events.create_date',
          'ai_api_keys.prefix as api_key_prefix',
          'ai_usage_events.provider_slug',
          'ai_usage_events.model_key',
          'ai_usage_events.prompt_tokens',
          'ai_usage_events.completion_tokens',
          'ai_usage_events.cost_micros',
          'ai_usage_events.outcome'
        )
        .orderBy('ai_usage_events.id', 'asc');
      if (from) query.where('ai_usage_events.create_date', '>=', from);
      if (to) query.where('ai_usage_events.create_date', '<', to);
      const rows = await query;

      const lines = [HEADERS.join(',')];
      for (const row of rows) {
        lines.push(
          [
            row.request_id,
            row.create_date,
            row.api_key_prefix,
            row.provider_slug,
            row.model_key,
            row.prompt_tokens,
            row.completion_tokens,
            row.cost_micros,
            row.outcome,
          ]
            .map(cell)
            .join(',')
        );
      }
      const csv = `${lines.join('\r\n')}\r\n`;

      return reply
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="moonwitness-usage-${companyId}.csv"`)
        .send(csv);
    }
  );
};
