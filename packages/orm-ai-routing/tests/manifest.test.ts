import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import knex, { type Knex } from 'knex';
import { installAddons } from '@moonwitness/orm';
import { manifest as baseManifest, ModelAccess } from '@moonwitness/orm-base';
import { AiProvider, manifest as aiRoutingManifest } from '../src/index.js';

describe('ai-routing addon', () => {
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
    await installAddons(db, [baseManifest, aiRoutingManifest]);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it('declares a single global catalog model with no dangling dependencies', () => {
    expect(aiRoutingManifest.name).toBe('ai-routing');
    expect(aiRoutingManifest.depends).toEqual(['base']);
    expect(aiRoutingManifest.models.map((model) => model.modelName)).toEqual([
      AiProvider.modelName,
    ]);
  });

  it('seeds one disabled loopback example and nothing that could egress', async () => {
    const rows = await db('ai_providers').select(
      'code',
      'company_id',
      'retention',
      'endpoint_host',
      'enabled'
    );
    expect(rows).toEqual([
      {
        code: 'local_loopback',
        company_id: null,
        retention: 'loopback',
        endpoint_host: '127.0.0.1',
        enabled: 0,
      },
    ]);
  });

  it('grants full model access to superadmin and no row to the ordinary user group', async () => {
    const grants = await ModelAccess.query()
      .where({ model_name: AiProvider.modelName })
      .withGraphFetched('group')
      .orderBy('id', 'asc');
    expect(grants.map((grant) => [grant.group?.code, grant.read, grant.create])).toEqual([
      ['superadmin', true, true],
    ]);
  });

  it('lets a company override the global row of the same code without duplicating the table', async () => {
    const company = await db('companies').first('id');
    if (!company) throw new Error('base addon must seed a default company');
    await AiProvider.query().insert({
      code: 'local_loopback',
      label: 'Company-scoped loopback runner',
      company_id: company.id,
      retention: 'loopback',
      endpoint_host: 'localhost',
      endpoint_port: 9000,
      endpoint_path: '/',
      priority: 5,
      cost_per_request: 0,
      enabled: true,
    });
    const rows = await AiProvider.query()
      .where({ code: 'local_loopback' })
      .orderBy('id', 'asc')
      .select('company_id', 'endpoint_port');
    expect(rows.map(({ company_id, endpoint_port }) => [company_id, endpoint_port])).toEqual([
      [null, 11434],
      [company.id, 9000],
    ]);
  });

  it('refuses a second global row with the same code', async () => {
    await expect(
      AiProvider.query().insert({
        code: 'local_loopback',
        label: 'Duplicate global row',
        retention: 'loopback',
        endpoint_host: 'localhost',
        endpoint_port: 11434,
        endpoint_path: '/',
        priority: 1,
        cost_per_request: 0,
        enabled: false,
      })
    ).rejects.toThrow(/UNIQUE/iu);
  });

  it('has no column that could store a credential in plaintext', () => {
    const columns = Object.keys(AiProvider.fields);
    expect(columns).toContain('secret_ref');
    expect(columns.some((column) => /api_?key|token|password|^secret$/iu.test(column))).toBe(false);
    expect(AiProvider.fields.secret_ref?.pattern).toBe('^MW_AI_SECRET_[A-Z0-9_]{1,80}$');
  });

  it('exposes exactly one view and one development-only menu for the catalog', () => {
    expect(aiRoutingManifest.views?.map((view) => view.model)).toEqual([AiProvider.modelName]);
    expect(aiRoutingManifest.menus).toEqual([
      {
        model: AiProvider.modelName,
        label: 'AI Providers',
        group: 'Technical',
        sequence: 495,
        developmentOnly: true,
      },
    ]);
  });
});
