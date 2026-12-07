import Fastify from 'fastify';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { installAddons } from '@moonwitness/orm';
import { manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as aiRoutingManifest } from '@moonwitness/orm-ai-routing';
import { magpieImportRoutes } from '../src/routes/magpie-import.routes.js';
import { planMagpieImport } from '../src/ai/magpie-import.js';
import { readProviderVault } from '../src/ai/provider-vault.js';

const FIXTURE = path.resolve(
  import.meta.dirname,
  '../../../packages/ai-routing/tests/fixtures/test.magpie-backup'
);
const FIXTURE_PASSPHRASE = 'fixture-passphrase-123';
const MASTER = 'test-vault-master-key-0123456789abcdef';

describe('planMagpieImport', () => {
  it('projects a provider onto a disabled catalog row', () => {
    const plan = planMagpieImport({
      providers: [
        {
          id: 'Acme Corp',
          name: 'Acme',
          chat: 'https://api.acme.test/v1',
          models: ['gpt-4o-mini'],
          key: 'sk-abc',
        },
      ],
    });
    expect(plan.rows).toHaveLength(1);
    expect(plan.rows[0]).toMatchObject({
      code: 'acme_corp',
      retention: 'third_party',
      endpoint_host: 'api.acme.test',
      endpoint_port: 443,
      enabled: false,
    });
    expect(plan.keys).toEqual({ acme_corp: 'sk-abc' });
  });

  it('skips a provider with no usable URL and says why', () => {
    const plan = planMagpieImport({ providers: [{ id: 'bare' }] });
    expect(plan.rows).toHaveLength(0);
    expect(plan.skipped.join(' ')).toContain('no usable');
  });

  it('names the parts of a backup that have no counterpart', () => {
    const plan = planMagpieImport({
      signIns: { openai: 'cookie' },
      usage: { calls: 1 },
      library: { instructions: ['x'] },
    });
    const skipped = plan.skipped.join(' ');
    expect(skipped).toContain('sign-ins');
    expect(skipped).toContain('usage history');
    expect(skipped).toContain('library');
  });

  it('gives earlier providers in the order a lower priority number', () => {
    const plan = planMagpieImport({
      order: ['second', 'first'],
      providers: [
        { id: 'first', chat: 'https://a.test/v1' },
        { id: 'second', chat: 'https://b.test/v1' },
      ],
    });
    const second = plan.rows.find((row) => row.code === 'second');
    const first = plan.rows.find((row) => row.code === 'first');
    expect(second?.priority).toBeLessThan(first?.priority ?? 0);
  });
});

describe('POST /api/ai/magpie/import', () => {
  let db: Knex;
  let app: ReturnType<typeof Fastify>;
  let vaultPath: string;
  let vaultDir: string;

  beforeEach(async () => {
    process.env.MW_VAULT_KEY = MASTER;
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await installAddons(db, [baseManifest, aiRoutingManifest]);
    vaultDir = mkdtempSync(path.join(tmpdir(), 'mw-magpie-import-'));
    vaultPath = path.join(vaultDir, 'vault.json');

    app = Fastify();
    app.decorateRequest('auth', null);
    app.decorate('db', db);
    app.decorate('ai', {
      generate: async () => ({ status: 'disabled' as const }),
      generateForCompany: async () => ({ status: 'disabled' as const }),
      generateStreamForCompany: async () => ({ status: 'disabled' as const }),
      stats: () => [],
      status: () => ({
        mode: 'disabled' as const,
        egress: 'loopback' as const,
        strategy: 'priority' as const,
        providerCount: 0,
        rejectedConfigurations: 0,
        providers: [],
      }),
      refresh: async () => {},
    });
    app.addHook('onRequest', async (request) => {
      request.auth = {
        userId: 1,
        companyId: 1,
        role: request.headers.authorization === 'Bearer user' ? 'user' : 'superadmin',
        groupPermissions: [],
      };
    });
    await app.register(magpieImportRoutes, { vaultPath });
  });

  afterEach(async () => {
    await app.close();
    await db.destroy();
    rmSync(vaultDir, { recursive: true, force: true });
  });

  it('refuses a request that is not superadmin', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/ai/magpie/import',
      headers: { authorization: 'Bearer user' },
      payload: {},
    });
    expect(response.statusCode).toBe(403);
  });

  it('rejects a wrong passphrase without writing anything', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/ai/magpie/import',
      headers: { authorization: 'Bearer test' },
      payload: await buildForm('wrong-passphrase'),
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain('passphrase');
    expect(await db('ai_providers').where({ code: 'acme' })).toHaveLength(0);
  });

  it('imports the fixture backup as a disabled row and stores the key in the vault', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/ai/magpie/import',
      headers: { authorization: 'Bearer test' },
      payload: await buildForm(FIXTURE_PASSPHRASE),
    });
    expect(response.statusCode).toBe(200);
    const rows = await db('ai_providers').where({ code: 'acme' }).select('*');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ code: 'acme' });
    // SQLite stores booleans as 0/1; the row is disabled either way.
    expect(rows[0].enabled === false || rows[0].enabled === 0).toBe(true);
    expect(JSON.stringify(rows[0])).not.toContain('sk-fixture');

    const vault = await readProviderVault(vaultPath, MASTER);
    expect(vault.entries.acme).toBe('sk-fixture-0123456789abcdef');
  });

  it('is idempotent: a second import inserts nothing new', async () => {
    const first = await app.inject({
      method: 'POST',
      url: '/api/ai/magpie/import',
      headers: { authorization: 'Bearer test' },
      payload: await buildForm(FIXTURE_PASSPHRASE),
    });
    expect(first.statusCode).toBe(200);
    const second = await app.inject({
      method: 'POST',
      url: '/api/ai/magpie/import',
      headers: { authorization: 'Bearer test' },
      payload: await buildForm(FIXTURE_PASSPHRASE),
    });
    expect(second.json().data.already_present).toContain('acme');
    expect(await db('ai_providers').where({ code: 'acme' })).toHaveLength(1);
  });

  async function buildForm(passphrase: string): Promise<FormData> {
    const data = new FormData();
    data.set('passphrase', passphrase);
    data.set(
      'backup',
      new Blob([readFileSync(FIXTURE)], { type: 'application/octet-stream' }),
      'test.magpie-backup'
    );
    return data;
  }
});
