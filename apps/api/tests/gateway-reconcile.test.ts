import Fastify from 'fastify';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as gatewayManifest } from '@moonwitness/orm-ai-gateway';
import { manifest as usageManifest } from '@moonwitness/orm-ai-usage';
import { aiUsageExportRoutes } from '../src/routes/ai-usage-export.routes.js';

/**
 * Reconciliation guard.
 *
 * An invoice is only trustworthy if the number on it can be recomputed from the ledger. This test
 * reads the CSV the way an operator would — by summing the `cost_micros` column — and compares it
 * to a direct SQL sum with exact integer equality. The negative test deletes one row to prove the
 * assertion is not vacuously true.
 */

function parseCsv(text: string): Record<string, string>[] {
  const lines = text.trim().split('\r\n');
  const headers = (lines[0] ?? '').split(',');
  return lines.slice(1).map((line) => {
    const cells = line.split(',');
    return Object.fromEntries(headers.map((header, index) => [header, cells[index] ?? '']));
  });
}

describe('CSV reconciliation', () => {
  let db: Knex;
  let app: ReturnType<typeof Fastify>;
  let companyId: number;

  const FROM = '2026-12-01T00:00:00.000Z';
  const TO = '2027-01-01T00:00:00.000Z';

  async function seed(rows: readonly number[]): Promise<void> {
    for (const [index, micros] of rows.entries()) {
      await db('ai_usage_events').insert({
        company_id: companyId,
        provider_slug: 'alpha',
        outcome: 'generated',
        duration_ms: 10,
        cost_unit: 0,
        cost_micros: micros,
        request_id: `reconcile_${index}`,
        prompt_tokens: 10,
        completion_tokens: 5,
        create_date: `2026-12-0${index + 1}T10:00:00.000Z`,
      });
    }
  }

  beforeEach(async () => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await installAddons(db, [baseManifest, gatewayManifest, usageManifest]);
    companyId = Number((await Company.query(db).insertAndFetch({ name: 'Acme' })).id);

    app = Fastify();
    app.decorateRequest('auth', null);
    app.decorate('db', db);
    app.addHook('onRequest', async (request) => {
      request.auth = { userId: 1, companyId, role: 'superadmin', groupPermissions: [] };
    });
    await app.register(aiUsageExportRoutes);
  });

  afterEach(async () => {
    await app.close();
    await db.destroy();
  });

  async function csvTotal(): Promise<number> {
    const response = await app.inject({
      method: 'GET',
      url: `/api/ai/gateway/usage/export.csv?from=${FROM}&to=${TO}`,
    });
    expect(response.statusCode).toBe(200);
    return parseCsv(response.body).reduce((sum, row) => sum + Number(row.cost_micros), 0);
  }

  async function ledgerTotal(): Promise<number> {
    const row = await db('ai_usage_events')
      .where({ company_id: companyId })
      .where('create_date', '>=', FROM)
      .where('create_date', '<', TO)
      .sum<{ total: number | string | null }>({ total: 'cost_micros' })
      .first();
    return Number(row?.total ?? 0);
  }

  it('matches the CSV column sum to the ledger sum exactly', async () => {
    await seed([1, 11, 1_005, 250, 7]);
    const fromCsv = await csvTotal();
    const fromLedger = await ledgerTotal();
    expect(fromLedger).toBe(1_274);
    expect(fromCsv).toBe(fromLedger);
  });

  it('fails when one exported row is missing', async () => {
    await seed([100, 200, 300]);
    expect(await csvTotal()).toBe(600);

    const rows = parseCsv(
      (
        await app.inject({
          method: 'GET',
          url: `/api/ai/gateway/usage/export.csv?from=${FROM}&to=${TO}`,
        })
      ).body
    );
    // Simulate a truncated export. If the comparison were vacuous — always passing regardless of
    // the rows — this guard would not protect an invoice from a partially written CSV.
    const truncated = rows.filter((row) => row.request_id !== 'reconcile_1');
    const truncatedTotal = truncated.reduce((sum, row) => sum + Number(row.cost_micros), 0);
    expect(truncatedTotal).toBe(400);
    expect(truncatedTotal).not.toBe(await ledgerTotal());
  });

  it('rejects a database-level delete, so the ledger cannot silently lose a row', async () => {
    await seed([100]);
    await expect(
      db('ai_usage_events').where({ request_id: 'reconcile_0' }).delete()
    ).rejects.toThrow(/append-only/u);
  });
});
