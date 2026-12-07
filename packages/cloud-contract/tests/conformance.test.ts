import { describe, it, expect } from 'vitest';
import {
  runConformance,
  validateFixture,
  loadJson,
  loadSchema,
  findFixtures,
  matchSchema,
  validateContractMessageShape,
  CONFORMANCE_DIR,
} from '../src/index.js';
import { join } from 'node:path';

describe('Cloud Contract Conformance Runner', () => {
  it('validates every local fixture against its schema', () => {
    const report = runConformance();
    expect(report.summary.total).toBe(3);
    expect(report.summary.failed).toBe(0);
    expect(report.summary.passed).toBe(report.summary.total);
  });

  it('uses local fixtures only with no network access', () => {
    const fixtures = findFixtures(CONFORMANCE_DIR);
    expect(fixtures.length).toBe(3);
    for (const fixture of fixtures) {
      expect(fixture.startsWith(CONFORMANCE_DIR)).toBe(true);
      expect(fixture.endsWith('.json')).toBe(true);
    }
  });

  it('validates the RADIUS happy-path fixture', () => {
    const fixturePath = join(CONFORMANCE_DIR, 'radius/access_accept.json');
    const result = validateFixture(fixturePath);
    expect(result.valid).toBe(true);
    expect(result.schemaPath).toContain('radius-fixture.schema.json');
    expect(validateContractMessageShape(fixturePath)).toEqual([]);
  });

  it('validates the ACS bootstrap inform fixture', () => {
    const fixturePath = join(CONFORMANCE_DIR, 'acs/bootstrap_inform.json');
    const result = validateFixture(fixturePath);
    expect(result.valid).toBe(true);
    expect(result.schemaPath).toContain('acs-fixture.schema.json');
    expect(validateContractMessageShape(fixturePath)).toEqual([]);
  });

  it('validates the telemetry flow enrichment fixture', () => {
    const fixturePath = join(CONFORMANCE_DIR, 'telemetry/flow_enrichment.json');
    const result = validateFixture(fixturePath);
    expect(result.valid).toBe(true);
    expect(result.schemaPath).toContain('telemetry-fixture.schema.json');
    expect(validateContractMessageShape(fixturePath)).toEqual([]);
  });

  it('loads all three 2020-12 schemas with expected titles', () => {
    expect(loadSchema('radius-fixture.schema.json').schema.title).toBe(
      'RADIUS Conformance Fixture Schema'
    );
    expect(loadSchema('acs-fixture.schema.json').schema.title).toBe(
      'ACS Conformance Fixture Schema'
    );
    expect(loadSchema('telemetry-fixture.schema.json').schema.title).toBe(
      'Telemetry flow enrichment conformance fixture'
    );
  });

  it('maps each fixture family to the correct schema', () => {
    expect(matchSchema(join(CONFORMANCE_DIR, 'radius/access_accept.json'))).toBe(
      'radius-fixture.schema.json'
    );
    expect(matchSchema(join(CONFORMANCE_DIR, 'acs/bootstrap_inform.json'))).toBe(
      'acs-fixture.schema.json'
    );
    expect(matchSchema(join(CONFORMANCE_DIR, 'telemetry/flow_enrichment.json'))).toBe(
      'telemetry-fixture.schema.json'
    );
    expect(matchSchema(join(CONFORMANCE_DIR, 'unknown/fixture.json'))).toBeNull();
  });

  it('rejects malformed contract message shape', () => {
    const issues = validateContractMessageShape(join(CONFORMANCE_DIR, 'radius/access_accept.json'));
    expect(issues).toEqual([]);
    expect(
      validateContractMessageShape(join(CONFORMANCE_DIR, 'schemas/radius-fixture.schema.json'))
    ).toContain('unsupported fixture type: schemas/radius-fixture.schema.json');
  });

  it('checks RADIUS redaction placeholders and ACS secret references', () => {
    const radius = loadJson(join(CONFORMANCE_DIR, 'radius/access_accept.json'));
    const acs = loadJson(join(CONFORMANCE_DIR, 'acs/bootstrap_inform.json'));
    expect(JSON.stringify(radius)).toContain('REDACTED');
    expect(JSON.stringify(acs)).toContain('secretRef');
    expect(JSON.stringify(acs)).not.toContain('real-password');
  });
});
