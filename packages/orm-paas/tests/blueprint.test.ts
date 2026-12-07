import { describe, expect, it } from 'vitest';
import type { SeedRecord } from '@moonwitness/orm';
import { manifest, PaasBlueprint, PaasProvisionJob } from '../src/index.js';

const blueprintSeeds = (manifest.data ?? []).filter(
  (record) => record.model.modelName === PaasBlueprint.modelName
);

function seedString(record: SeedRecord, key: string): string {
  const value = record.values[key];
  return typeof value === 'string' ? value : '';
}

function parseJson(text: string): unknown {
  return JSON.parse(text) as unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Collects every `[key, value]` pair of a parsed JSON document.
 */
function collectEntries(value: unknown, path = '$'): Array<[string, unknown, string]> {
  if (Array.isArray(value)) {
    return value.flatMap((entry, index) => collectEntries(entry, `${path}[${index}]`));
  }
  if (isRecord(value)) {
    return Object.entries(value).flatMap(([key, entry]) => [
      [key, entry, `${path}.${key}`] as [string, unknown, string],
      ...collectEntries(entry, `${path}.${key}`),
    ]);
  }
  return [];
}

const SECRETISH_KEY = /(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)/iu;
const PLACEHOLDER = /^\{[a-z0-9_]+\}$/iu;

describe('paas blueprint and provision job catalog', () => {
  it('registers blueprint and provision job models', () => {
    const modelNames = manifest.models.map((model) => model.modelName);
    expect(modelNames).toContain(PaasBlueprint.modelName);
    expect(modelNames).toContain(PaasProvisionJob.modelName);
    expect(modelNames).toHaveLength(5);
  });

  it('exposes the ADR 0009 blueprint fields', () => {
    expect(Object.keys(PaasBlueprint.fields)).toEqual(
      expect.arrayContaining([
        'slug',
        'category',
        'driver_compatibility',
        'template_spec',
        'capabilities',
        'default_port',
        'healthcheck',
        'parameter_schema',
      ])
    );
    expect(PaasBlueprint.fields.driver_compatibility?.values).toEqual([
      'coolify',
      'cloud_agent',
      'dokploy',
      'portainer',
      'custom',
    ]);
    expect(PaasBlueprint.fields.category?.values).toEqual([
      'app',
      'compose',
      'database',
      'messaging',
      'storage',
    ]);
    expect(PaasBlueprint.fields.capabilities?.default).toBe('[]');
    expect(PaasBlueprint.fields.default_port?.kind).toBe('integer');
    expect(PaasBlueprint.fields.healthcheck?.default).toBe('{}');
    expect(PaasBlueprint.fields.parameter_schema?.default).toBe('[]');
    expect(PaasBlueprint.fields.template_spec?.default).toBe('{}');
  });

  it('exposes the ADR 0009 provision job fields and state machine', () => {
    expect(Object.keys(PaasProvisionJob.fields)).toEqual(
      expect.arrayContaining([
        'connector',
        'blueprint',
        'target_project',
        'target_environment',
        'command_id',
        'workload',
        'error_summary',
      ])
    );
    expect(PaasProvisionJob.fields.status?.values).toEqual([
      'queued',
      'running',
      'succeeded',
      'failed',
      'rolled_back',
      'cancelled',
    ]);
    expect(PaasProvisionJob.fields.command_id?.unique).toBe(true);
  });

  it('seeds exactly four global baseline blueprints with unique slugs', () => {
    expect(blueprintSeeds).toHaveLength(4);
    const slugs = blueprintSeeds.map((record) => seedString(record, 'slug'));
    expect(slugs).toEqual(['gowa-whatsapp', 'garage-s3', 'nextjs-app', 'fastify-postgres']);
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const record of blueprintSeeds) {
      expect(record.values.company ?? null).toBeNull();
    }
    const categories = blueprintSeeds.map((record) => seedString(record, 'category'));
    expect(categories).toEqual(['messaging', 'storage', 'app', 'app']);
  });

  it('never stores plaintext secret values in seeded blueprint specs', () => {
    for (const record of blueprintSeeds) {
      const templateSpec = parseJson(seedString(record, 'template_spec'));
      const parameterSchema = parseJson(seedString(record, 'parameter_schema'));
      for (const [key, value] of collectEntries(templateSpec)) {
        if (!SECRETISH_KEY.test(key)) continue;
        expect(typeof value, `secretish key ${key} must not carry a value`).toBe('string');
        expect(value as string).toMatch(PLACEHOLDER);
      }
      for (const [key, value] of collectEntries(parameterSchema)) {
        if (!SECRETISH_KEY.test(key)) continue;
        expect(key).toBe('is_secret');
        expect(typeof value).toBe('boolean');
      }
    }
  });

  it('declares parameter schema entries with only key and is_secret flags', () => {
    for (const record of blueprintSeeds) {
      const parameterSchema = parseJson(seedString(record, 'parameter_schema'));
      expect(Array.isArray(parameterSchema)).toBe(true);
      const entries = parameterSchema as unknown[];
      expect(entries.length).toBeGreaterThan(0);
      for (const entry of entries) {
        expect(isRecord(entry)).toBe(true);
        expect(Object.keys(entry as Record<string, unknown>).sort()).toEqual(['is_secret', 'key']);
        expect(typeof (entry as Record<string, unknown>).key).toBe('string');
        expect(typeof (entry as Record<string, unknown>).is_secret).toBe('boolean');
      }
    }
  });

  it('publishes menus for blueprints and provision jobs', () => {
    const menus = manifest.menus ?? [];
    const blueprintMenu = menus.find((menu) => menu.model === PaasBlueprint.modelName);
    const jobMenu = menus.find((menu) => menu.model === PaasProvisionJob.modelName);
    expect(blueprintMenu).toMatchObject({
      model: PaasBlueprint.modelName,
      group: 'Infrastructure',
      sequence: 640,
    });
    expect(jobMenu).toMatchObject({
      model: PaasProvisionJob.modelName,
      group: 'Infrastructure',
      sequence: 650,
    });
  });
});
