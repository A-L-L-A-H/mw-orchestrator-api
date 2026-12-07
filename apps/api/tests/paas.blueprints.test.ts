import { describe, it, expect } from 'vitest';
import {
  blueprintCommandId,
  collectTemplatePlaceholders,
  parseBlueprintRow,
  resolveBlueprintTemplate,
  summarizeProvisionError,
  validateBlueprintParameters,
  PaasBlueprintError,
  PAAS_BLUEPRINT_SLUGS,
  type PaasBlueprintSpec,
} from '../src/paas/blueprints.js';

function row(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    slug: 'gowa-whatsapp',
    label: 'GoWA WhatsApp',
    category: 'messaging',
    driver_compatibility: 'coolify',
    template_spec: JSON.stringify({
      services: {
        gowa: {
          image: 'aldinokemot/goWA:latest',
          environment: {
            WHATSAPP_PASSWORD: '{gowa_password}',
            WHATSAPP_PHONE_NUMBER: '{gowa_phone_number}',
          },
        },
      },
    }),
    capabilities: '["compose","private_network"]',
    default_port: 3000,
    healthcheck: '{"type":"http","path":"/health","port":3000}',
    parameter_schema:
      '[{"key":"gowa_password","is_secret":true},{"key":"gowa_phone_number","is_secret":false}]',
    enabled: true,
    ...overrides,
  };
}

function spec(overrides: Partial<PaasBlueprintSpec> = {}): PaasBlueprintSpec {
  return {
    ...parseBlueprintRow(row()),
    ...overrides,
  };
}

describe('M18.08 / blueprint catalog', () => {
  it('ships the four ADR 0009 baseline slugs', () => {
    expect([...PAAS_BLUEPRINT_SLUGS].sort()).toEqual(
      ['fastify-postgres', 'garage-s3', 'gowa-whatsapp', 'nextjs-app'].sort()
    );
  });

  it('parses a seeded row into a validated spec', () => {
    const parsed = parseBlueprintRow(row());
    expect(parsed.slug).toBe('gowa-whatsapp');
    expect(parsed.category).toBe('messaging');
    expect(parsed.driverCompatibility).toBe('coolify');
    expect(parsed.defaultPort).toBe(3000);
    expect(parsed.parameters).toEqual([
      { key: 'gowa_password', is_secret: true },
      { key: 'gowa_phone_number', is_secret: false },
    ]);
  });

  it('rejects a malformed template spec JSON document', () => {
    expect(() => parseBlueprintRow(row({ template_spec: 'not-json' }))).toThrow(PaasBlueprintError);
  });

  it('rejects a template spec that is not an object', () => {
    expect(() => parseBlueprintRow(row({ template_spec: '[]' }))).toThrow(PaasBlueprintError);
  });

  it('rejects a parameter schema that is not an array', () => {
    expect(() => parseBlueprintRow(row({ parameter_schema: '{}' }))).toThrow(PaasBlueprintError);
  });

  it('rejects a duplicate parameter key', () => {
    expect(() =>
      parseBlueprintRow(
        row({
          parameter_schema:
            '[{"key":"gowa_password","is_secret":true},{"key":"gowa_password","is_secret":true}]',
        })
      )
    ).toThrow(PaasBlueprintError);
  });

  it('rejects an invalid slug', () => {
    expect(() => parseBlueprintRow(row({ slug: 'Bad Slug!' }))).toThrow(PaasBlueprintError);
  });
});

describe('M18.08 / collectTemplatePlaceholders', () => {
  it('finds every nested {token}, deduplicated and sorted', () => {
    const tokens = collectTemplatePlaceholders({
      services: {
        b: { environment: { Z: '{z_secret}' } },
        a: { environment: { A: '{a_secret}', B: 'pre-{a_secret}-post' } },
      },
    });
    expect(tokens).toEqual(['a_secret', 'z_secret']);
  });

  it('ignores non-string values', () => {
    expect(collectTemplatePlaceholders({ a: 1, b: true, c: null })).toEqual([]);
  });
});

describe('M18.08 / validateBlueprintParameters', () => {
  it('accepts a complete, declared parameter set', () => {
    const values = validateBlueprintParameters(spec(), {
      gowa_password: 'pw',
      gowa_phone_number: '628',
    });
    expect(values).toEqual({ gowa_password: 'pw', gowa_phone_number: '628' });
  });

  it('rejects a missing template placeholder', () => {
    expect(() => validateBlueprintParameters(spec(), { gowa_password: 'pw' })).toThrow(
      PaasBlueprintError
    );
  });

  it('rejects an undeclared extra key', () => {
    let caught: unknown;
    try {
      validateBlueprintParameters(spec(), {
        gowa_password: 'pw',
        gowa_phone_number: '628',
        sneaky: 'x',
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PaasBlueprintError);
    expect((caught as PaasBlueprintError).code).toBe('BLUEPRINT_UNKNOWN_PARAMETER');
    expect((caught as PaasBlueprintError).statusCode).toBe(400);
  });

  it('rejects a non-string parameter value', () => {
    expect(() =>
      validateBlueprintParameters(spec(), {
        gowa_password: 123,
        gowa_phone_number: '628',
      })
    ).toThrow(PaasBlueprintError);
  });

  it('rejects an empty secret value', () => {
    expect(() =>
      validateBlueprintParameters(spec(), { gowa_password: '', gowa_phone_number: '628' })
    ).toThrow(PaasBlueprintError);
  });

  it('rejects when a declared secret is not referenced by the template', () => {
    const narrow = spec({
      templateSpec: { services: { a: { environment: { P: '{a_key}' } } } },
      parameters: [
        { key: 'a_key', is_secret: false },
        { key: 'unused_secret', is_secret: true },
      ],
    });
    expect(() => validateBlueprintParameters(narrow, { a_key: 'v' })).toThrow(PaasBlueprintError);
  });

  it('keeps an unreferenced declared secret for idempotency without rendering it', () => {
    const narrow = spec({
      templateSpec: { services: { a: { environment: { P: '{a_key}' } } } },
      parameters: [
        { key: 'a_key', is_secret: false },
        { key: 'unused_secret', is_secret: true },
      ],
    });
    const values = validateBlueprintParameters(narrow, { a_key: 'v', unused_secret: 's3cret' });
    expect(values).toEqual({ a_key: 'v', unused_secret: 's3cret' });
    expect(JSON.stringify(resolveBlueprintTemplate(narrow, values))).not.toContain('s3cret');
  });
});

describe('M18.08 / resolveBlueprintTemplate', () => {
  it('substitutes every placeholder with the supplied value', () => {
    const rendered = resolveBlueprintTemplate(spec(), {
      gowa_password: 's3cret',
      gowa_phone_number: '628123',
    });
    const env = (
      rendered as {
        services: Record<string, { environment: Record<string, string> }>;
      }
    ).services.gowa.environment;
    expect(env.WHATSAPP_PASSWORD).toBe('s3cret');
    expect(env.WHATSAPP_PHONE_NUMBER).toBe('628123');
    expect(JSON.stringify(rendered)).not.toContain('{gowa_password}');
  });

  it('fails closed on an unresolved placeholder', () => {
    let caught: unknown;
    try {
      resolveBlueprintTemplate(spec(), { gowa_password: 'pw' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PaasBlueprintError);
    expect((caught as PaasBlueprintError).code).toBe('BLUEPRINT_UNRESOLVED_PLACEHOLDER');
  });

  it('preserves non-string scalar values unchanged', () => {
    const withNumbers = spec({
      templateSpec: { replicas: 2, enabled: true, note: '{k}' },
      parameters: [{ key: 'k', is_secret: false }],
    });
    const rendered = resolveBlueprintTemplate(withNumbers, { k: 'v' });
    expect(rendered.replicas).toBe(2);
    expect(rendered.enabled).toBe(true);
    expect(rendered.note).toBe('v');
  });
});

describe('M18.08 / blueprintCommandId idempotency', () => {
  const base = {
    slug: 'gowa-whatsapp',
    connectorId: 5,
    project: 'prod',
    environment: 'production',
  };

  it('is stable for identical inputs', () => {
    const a = blueprintCommandId(base.slug, base.connectorId, base.project, base.environment, {
      gowa_password: 'pw',
    });
    const b = blueprintCommandId(base.slug, base.connectorId, base.project, base.environment, {
      gowa_password: 'pw',
    });
    expect(a).toBe(b);
  });

  it('changes when a secret value changes', () => {
    const a = blueprintCommandId(base.slug, base.connectorId, base.project, base.environment, {
      gowa_password: 'pw1',
    });
    const b = blueprintCommandId(base.slug, base.connectorId, base.project, base.environment, {
      gowa_password: 'pw2',
    });
    expect(a).not.toBe(b);
  });

  it('changes when the connector, project, or environment changes', () => {
    const reference = blueprintCommandId(
      base.slug,
      base.connectorId,
      base.project,
      base.environment,
      {
        gowa_password: 'pw',
      }
    );
    expect(
      blueprintCommandId(base.slug, 6, base.project, base.environment, { gowa_password: 'pw' })
    ).not.toBe(reference);
    expect(
      blueprintCommandId(base.slug, base.connectorId, 'staging', base.environment, {
        gowa_password: 'pw',
      })
    ).not.toBe(reference);
    expect(
      blueprintCommandId(base.slug, base.connectorId, base.project, 'staging', {
        gowa_password: 'pw',
      })
    ).not.toBe(reference);
  });

  it('never embeds a plaintext secret value in the command id', () => {
    const id = blueprintCommandId(base.slug, base.connectorId, base.project, base.environment, {
      gowa_password: 'super-secret-password',
    });
    expect(id).not.toContain('super-secret-password');
    expect(id.startsWith('paas_provision_')).toBe(true);
  });
});

describe('M18.08 / summarizeProvisionError', () => {
  it('redacts bearer tokens and secret-shaped assignments', () => {
    const summary = summarizeProvisionError(
      new Error('failed: Authorization: Bearer abc123def API_KEY=deadbeef')
    );
    expect(summary).not.toContain('abc123def');
    expect(summary).not.toContain('deadbeef');
    expect(summary).toContain('[REDACTED]');
  });

  it('handles non-Error throwables', () => {
    expect(summarizeProvisionError('plain string failure')).toContain('plain string failure');
    expect(summarizeProvisionError(undefined)).toBe('Provisioning failed');
  });
});
