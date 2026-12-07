import type { Knex } from 'knex';
import type { AiProviderRow } from '@moonwitness/orm-ai-routing';
import { AI_PROVIDER_COLUMNS, type AiProviderQuery } from '../plugins/ai-routing.plugin.js';

const TABLE = 'ai_providers';

function toRow(record: Record<string, unknown>): AiProviderRow {
  return {
    code: String(record.code),
    label: record.label === null || record.label === undefined ? undefined : String(record.label),
    retention: record.retention === 'third_party' ? 'third_party' : 'loopback',
    endpoint_host: String(record.endpoint_host),
    endpoint_port: Number(record.endpoint_port),
    endpoint_path: String(record.endpoint_path),
    dialect: record.dialect === 'moonwitness' ? 'moonwitness' : 'openai',
    model: record.model === null || record.model === undefined ? null : String(record.model),
    response_limit:
      record.response_limit === null || record.response_limit === undefined
        ? null
        : Number(record.response_limit),
    priority: Number(record.priority),
    cost_per_request: Number(record.cost_per_request),
    secret_ref:
      record.secret_ref === null || record.secret_ref === undefined
        ? null
        : String(record.secret_ref),
    enabled: record.enabled === true || record.enabled === 1,
  };
}

/**
 * Reads the catalog with the override rule applied in SQL-adjacent code rather than in a join.
 *
 * A company row replaces the global row that shares its code; every other global row survives.
 * Doing this in memory keeps the rule identical for SQLite and PostgreSQL, and the catalog is
 * small by construction because a provider needs an operator decision to exist.
 */
export function mergeCatalogRows(
  globalRows: readonly AiProviderRow[],
  companyRows: readonly AiProviderRow[]
): readonly AiProviderRow[] {
  const overridden = new Set(companyRows.map(({ code }) => code));
  return [...globalRows.filter(({ code }) => !overridden.has(code)), ...companyRows];
}

export function createCatalogProviderQuery(db: Knex): AiProviderQuery {
  return {
    async rows(companyId: number | null) {
      const globalRows: AiProviderRow[] = (
        await db(TABLE)
          .whereNull('company_id')
          .where({ active: true })
          .select('company_id', ...AI_PROVIDER_COLUMNS)
      ).map(toRow);
      if (companyId === null)
        return globalRows.sort((left, right) => left.priority - right.priority);
      const companyRows: AiProviderRow[] = (
        await db(TABLE)
          .where({ company_id: companyId })
          .where({ active: true })
          .select('company_id', ...AI_PROVIDER_COLUMNS)
      ).map(toRow);
      return [...mergeCatalogRows(globalRows, companyRows)].sort(
        (left, right) => left.priority - right.priority || left.code.localeCompare(right.code)
      );
    },
  };
}
