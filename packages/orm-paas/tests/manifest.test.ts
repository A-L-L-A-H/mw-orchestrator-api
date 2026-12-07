import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import knex, { type Knex } from 'knex';
import { installAddons } from '@moonwitness/orm';
import { manifest as baseManifest, ModelAccess } from '@moonwitness/orm-base';
import {
  assertAllowedPaasEndpoint,
  isLoopbackHost,
  isPrivateIpv4,
  manifest as paasManifest,
  PaasActionLog,
  PaasBlueprint,
  PaasConnector,
  PaasProvisionJob,
  PaasWorkload,
  parseConnectorEndpoint,
  resolveConnectorSecretRef,
} from '../src/index.js';

describe('paas addon', () => {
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
    await installAddons(db, [baseManifest, paasManifest]);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it('declares connector, workload, blueprint, provision job, and action log models', () => {
    expect(paasManifest.name).toBe('paas');
    expect(paasManifest.depends).toEqual(['base']);
    expect(paasManifest.models.map((model) => model.modelName)).toEqual([
      PaasConnector.modelName,
      PaasWorkload.modelName,
      PaasBlueprint.modelName,
      PaasProvisionJob.modelName,
      PaasActionLog.modelName,
    ]);
  });

  it('seeds a single disabled loopback Coolify example', async () => {
    const rows = await db('paas_connectors').select(
      'code',
      'driver',
      'scheme',
      'endpoint_host',
      'endpoint_port',
      'retention',
      'enabled'
    );
    expect(rows).toEqual([
      {
        code: 'local_coolify',
        driver: 'coolify',
        scheme: 'http',
        endpoint_host: '127.0.0.1',
        endpoint_port: 8000,
        retention: 'loopback',
        enabled: 0,
      },
    ]);
  });

  it('grants CRUD access to superadmin only so generic routes cannot bypass tenant scoping', async () => {
    const grants = await ModelAccess.query()
      .whereIn('model_name', [
        PaasConnector.modelName,
        PaasWorkload.modelName,
        PaasBlueprint.modelName,
        PaasProvisionJob.modelName,
        PaasActionLog.modelName,
      ])
      .withGraphFetched('group')
      .orderBy('id', 'asc');
    expect(
      grants.map((grant) => [grant.model_name, grant.group?.code, grant.read, grant.write])
    ).toEqual([
      [PaasConnector.modelName, 'superadmin', true, true],
      [PaasWorkload.modelName, 'superadmin', true, true],
      [PaasBlueprint.modelName, 'superadmin', true, true],
      [PaasProvisionJob.modelName, 'superadmin', true, true],
      [PaasActionLog.modelName, 'superadmin', true, true],
    ]);
  });

  it('enforces global uniqueness on connector code when company_id is null', async () => {
    await expect(
      PaasConnector.query().insert({
        code: 'local_coolify',
        label: 'Duplicate global connector',
        driver: 'coolify',
        scheme: 'http',
        endpoint_host: 'localhost',
        endpoint_port: 8000,
        endpoint_path: '/api/v1',
        retention: 'loopback',
        enabled: false,
      })
    ).rejects.toThrow(/UNIQUE/iu);
  });

  it('has no column that could store a plaintext credential', () => {
    const allFields = [
      ...Object.keys(PaasConnector.fields),
      ...Object.keys(PaasWorkload.fields),
      ...Object.keys(PaasActionLog.fields),
    ];
    expect(allFields).toContain('secret_ref');
    expect(allFields).toContain('secret_vault_path');
    expect(allFields.some((col) => /api_?key|token|password|^secret$/iu.test(col))).toBe(false);
    expect(PaasConnector.fields.secret_ref?.pattern).toBe('^MW_PAAS_SECRET_[A-Z0-9_]{1,80}$');
  });

  it('parses IPv4, private network, and hostname endpoints and blocks unsafe inputs', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isPrivateIpv4('10.20.30.40')).toBe(true);
    expect(isPrivateIpv4('100.64.1.5')).toBe(true);
    expect(isPrivateIpv4('8.8.8.8')).toBe(false);

    const resolved = parseConnectorEndpoint({
      code: 'prod_coolify',
      scheme: 'https',
      retention: 'private_network',
      endpoint_host: '192.168.10.5',
      endpoint_port: 8000,
      endpoint_path: 'api/v1/',
    });
    expect(resolved.baseUrl).toBe('https://192.168.10.5:8000/api/v1');
    expect(resolved.privateNetwork).toBe(true);

    expect(() =>
      parseConnectorEndpoint({
        code: 'bad_host',
        scheme: 'https',
        retention: 'external',
        endpoint_host: 'user:pass@coolify.example.com',
        endpoint_port: 443,
        endpoint_path: '/api/v1',
      })
    ).toThrow(/invalid endpoint_host/iu);

    expect(() =>
      parseConnectorEndpoint({
        code: 'bad_ip',
        scheme: 'http',
        retention: 'private_network',
        endpoint_host: '192.168.999.1',
        endpoint_port: 8000,
        endpoint_path: '/api/v1',
      })
    ).toThrow(/invalid IPv4/iu);
  });

  it('fails closed on non-allowlisted endpoints and resolves secret_ref strictly', () => {
    const privateRow = {
      code: 'lan_coolify',
      scheme: 'http' as const,
      retention: 'private_network' as const,
      endpoint_host: '10.0.5.12',
      endpoint_port: 8000,
      endpoint_path: '/api/v1',
    };

    expect(() =>
      assertAllowedPaasEndpoint(privateRow, {
        egress: 'loopback',
        allowedHosts: [],
        allowPrivateNetwork: false,
      })
    ).toThrow(/loopback-only/iu);

    expect(
      assertAllowedPaasEndpoint(privateRow, {
        egress: 'allowlist',
        allowedHosts: [],
        allowPrivateNetwork: true,
      }).baseUrl
    ).toBe('http://10.0.5.12:8000/api/v1');

    expect(
      assertAllowedPaasEndpoint(
        {
          code: 'cloud_coolify',
          scheme: 'https',
          retention: 'external',
          endpoint_host: 'coolify.moonwitness.biz.id',
          endpoint_port: 443,
          endpoint_path: '/api/v1',
        },
        {
          egress: 'allowlist',
          allowedHosts: ['coolify.moonwitness.biz.id'],
          allowPrivateNetwork: false,
        }
      ).baseUrl
    ).toBe('https://coolify.moonwitness.biz.id/api/v1');

    expect(
      resolveConnectorSecretRef('MW_PAAS_SECRET_PROD', { MW_PAAS_SECRET_PROD: ' tok123 ' })
    ).toBe('tok123');
    expect(() => resolveConnectorSecretRef('BAD_NAME', {})).toThrow(/Invalid PaaS secret_ref/iu);
  });
});
