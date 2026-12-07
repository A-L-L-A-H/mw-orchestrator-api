import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as gatewayManifest } from '@moonwitness/orm-ai-gateway';
import {
  generateGatewayKey,
  hashGatewayKey,
  issueGatewayKey,
  parseScopes,
  revokeGatewayKey,
  verifyGatewayKey,
} from '../src/ai/gateway-keys.js';

async function makeDb(): Promise<Knex> {
  const db = knex({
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
  await installAddons(db, [baseManifest, gatewayManifest]);
  return db;
}

describe('gateway key issuance', () => {
  let db: Knex;
  let companyId: number;

  beforeEach(async () => {
    db = await makeDb();
    const company = await Company.query(db).insertAndFetch({ name: 'Acme' });
    companyId = Number(company.id);
  });
  afterEach(async () => {
    await db.destroy();
  });

  it('returns the raw key once and stores only its hash', async () => {
    const { issued, id } = await issueGatewayKey(
      db,
      { companyId, userId: 1 },
      { name: 'Production' }
    );

    expect(issued.key.startsWith('mw_live_')).toBe(true);
    expect(issued.key.length).toBeGreaterThan(40);
    expect(issued.hash).toMatch(/^[a-f0-9]{64}$/u);

    const row = await db('ai_api_keys').where({ id }).first();
    expect(row.hash).toBe(issued.hash);
    expect(row.prefix).toBe(issued.key.slice(0, 12));

    // Nothing stored may equal the raw key, and no column may hold a substring of it beyond the
    // declared prefix. This is the check that would catch a future "debug" column.
    const values = Object.values(row as Record<string, unknown>).map((value) => String(value));
    expect(values).not.toContain(issued.key);
    for (const value of values) {
      if (value.length > 12) expect(issued.key.includes(value)).toBe(false);
    }
  });

  it('verifies a live key and reports its company', async () => {
    const { issued, id } = await issueGatewayKey(
      db,
      { companyId, userId: 7 },
      { name: 'Laptop', scopes: ['openai', 'anthropic'] }
    );

    const verified = await verifyGatewayKey(db, issued.key);
    expect(verified).toEqual({
      id,
      companyId,
      scopes: ['openai', 'anthropic'],
      rateLimitRpm: null,
      concurrencyLimit: null,
    });
  });

  it('rejects a revoked key', async () => {
    const { issued, id } = await issueGatewayKey(db, { companyId, userId: 1 }, { name: 'Old' });
    expect(await revokeGatewayKey(db, companyId, id)).toBe(true);

    expect(await verifyGatewayKey(db, issued.key)).toBeNull();
    // Revoking twice is a no-op rather than an error: the caller asked for a state, not an event.
    expect(await revokeGatewayKey(db, companyId, id)).toBe(false);
  });

  it('rejects an expired key and fails closed on an unparseable expiry', async () => {
    const expired = await issueGatewayKey(
      db,
      { companyId, userId: 1 },
      { name: 'Expired', expiresAt: '2020-01-01T00:00:00.000Z' }
    );
    expect(await verifyGatewayKey(db, expired.issued.key)).toBeNull();

    const future = await issueGatewayKey(
      db,
      { companyId, userId: 1 },
      { name: 'Future', expiresAt: '2999-01-01T00:00:00.000Z' }
    );
    expect(await verifyGatewayKey(db, future.issued.key)).not.toBeNull();

    await db('ai_api_keys').where({ id: future.id }).update({ expires_at: 'not-a-date' });
    expect(await verifyGatewayKey(db, future.issued.key)).toBeNull();
  });

  it('rejects a key whose company has been deactivated', async () => {
    const { issued } = await issueGatewayKey(db, { companyId, userId: 1 }, { name: 'Tenant' });
    await db('companies').where({ id: companyId }).update({ active: false });
    expect(await verifyGatewayKey(db, issued.key)).toBeNull();
  });

  it('rejects unknown, malformed and foreign tokens without distinguishing them', async () => {
    const { issued } = await issueGatewayKey(db, { companyId, userId: 1 }, { name: 'Real' });
    const wrongSecret = `${issued.key.slice(0, -4)}AAAA`;

    for (const candidate of ['', 'not-a-key', 'mw_live_short', wrongSecret, `${issued.key}x`]) {
      expect(await verifyGatewayKey(db, candidate)).toBeNull();
    }
  });

  it('scopes a key to its own company', async () => {
    const other = await Company.query(db).insertAndFetch({ name: 'Globex' });
    const mine = await issueGatewayKey(db, { companyId, userId: 1 }, { name: 'Mine' });
    const theirs = await issueGatewayKey(
      db,
      { companyId: Number(other.id), userId: 2 },
      { name: 'Theirs' }
    );

    expect((await verifyGatewayKey(db, mine.issued.key))?.companyId).toBe(companyId);
    expect((await verifyGatewayKey(db, theirs.issued.key))?.companyId).toBe(Number(other.id));
  });
});

describe('gateway key primitives', () => {
  it('generates distinct keys with a stable scheme prefix', () => {
    const a = generateGatewayKey();
    const b = generateGatewayKey();
    expect(a.key).not.toBe(b.key);
    expect(a.hash).not.toBe(b.hash);
    expect(a.prefix).toBe(a.key.slice(0, 12));
    expect(a.prefix.startsWith('mw_live_')).toBe(true);
  });

  it('hashes deterministically and never returns the input', () => {
    const raw = 'mw_live_secretvalue';
    expect(hashGatewayKey(raw)).toBe(hashGatewayKey(raw));
    expect(hashGatewayKey(raw)).not.toBe(hashGatewayKey(`${raw}2`));
    expect(hashGatewayKey(raw)).not.toContain('secretvalue');
  });

  it('parses scopes leniently but drops empties', () => {
    expect(parseScopes('openai, anthropic ,,')).toEqual(['openai', 'anthropic']);
    expect(parseScopes('')).toEqual([]);
    expect(parseScopes(null)).toEqual([]);
    expect(parseScopes(42)).toEqual([]);
  });
});
