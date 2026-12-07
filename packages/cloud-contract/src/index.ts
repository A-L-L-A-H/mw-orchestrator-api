import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, resolve, extname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
// packages/cloud-contract/src -> root is 3 levels up
export const PROJECT_ROOT = resolve(__dirname, '../../..');
export const CONFORMANCE_DIR = join(PROJECT_ROOT, 'contracts/conformance');
export const SCHEMAS_DIR = join(CONFORMANCE_DIR, 'schemas');

export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };

export interface FixtureValidationResult {
  fixturePath: string;
  schemaPath: string;
  valid: boolean;
  errors?: unknown[];
}

export interface ConformanceReport {
  timestamp: string;
  fixtures: FixtureValidationResult[];
  summary: {
    total: number;
    passed: number;
    failed: number;
  };
}

export function createAjvInstance(): Ajv2020 {
  // The M12 fixture schemas declare JSON Schema 2020-12; structural keywords
  // ($ref/type/enum/oneOf/additionalProperties) are enforced. Format assertions
  // are disabled because ACS artifacts intentionally use Go-template syntax
  // ({{.Model}}), not RFC 6570 uri-template. Critical shapes are checked in TS.
  const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false });
  addFormats.default(ajv, { mode: 'full' });
  return ajv;
}

export function loadJson<T = JsonValue>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf-8')) as T;
}

export function loadSchema(name: string) {
  const schemaPath = join(SCHEMAS_DIR, name);
  const schema = loadJson<JsonObject>(schemaPath);
  return { schema, schemaPath };
}

export function findFixtures(baseDir: string): string[] {
  const results: string[] = [];
  function walk(dir: string) {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else if (extname(entry) === '.json' && !entry.endsWith('.schema.json')) {
        results.push(full);
      }
    }
  }
  walk(baseDir);
  return results;
}

export function matchSchema(fixturePath: string): string | null {
  const rel = relative(CONFORMANCE_DIR, fixturePath).replace(/\\/g, '/');
  if (rel.startsWith('radius/')) return 'radius-fixture.schema.json';
  if (rel.startsWith('acs/')) return 'acs-fixture.schema.json';
  if (rel.startsWith('telemetry/')) return 'telemetry-fixture.schema.json';
  return null;
}

export function validateFixture(fixturePath: string): FixtureValidationResult {
  const schemaName = matchSchema(fixturePath);
  if (!schemaName) {
    return {
      fixturePath,
      schemaPath: 'none',
      valid: false,
      errors: [{ message: `No schema matched for ${fixturePath}` }],
    };
  }

  const ajv = createAjvInstance();
  const { schema, schemaPath } = loadSchema(schemaName);
  const validate = ajv.compile(schema);
  const fixture = loadJson<JsonObject>(fixturePath);
  const valid = Boolean(validate(fixture));

  return {
    fixturePath,
    schemaPath,
    valid,
    errors: valid ? undefined : (validate.errors ?? undefined),
  };
}

export function runConformance(): ConformanceReport {
  const fixtures = findFixtures(CONFORMANCE_DIR);
  const results = fixtures.map(validateFixture);

  const passed = results.filter((r) => r.valid).length;
  const failed = results.filter((r) => !r.valid).length;

  return {
    timestamp: new Date().toISOString(),
    fixtures: results,
    summary: {
      total: results.length,
      passed,
      failed,
    },
  };
}

function asObject(value: JsonValue | undefined): JsonObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

function asArray(value: JsonValue | undefined): JsonValue[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

function asString(value: JsonValue | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function requireShape(condition: boolean, message: string): string[] {
  return condition ? [] : [message];
}

/** Explicit TypeScript contract-shape checks for the three M12 fixtures. */
export function validateContractMessageShape(fixturePath: string): string[] {
  const fixture = loadJson<JsonObject>(fixturePath);
  const rel = relative(CONFORMANCE_DIR, fixturePath).replace(/\\/g, '/');

  if (rel.startsWith('radius/')) {
    const request = asObject(fixture.request);
    const expected = asObject(fixture.expected_response);
    const redactionRules = asArray(fixture.redaction_rules);
    const rules = [
      ...requireShape(asString(fixture.version) === '1.0.0', 'radius: invalid fixture version'),
      ...requireShape(
        asString(fixture.scenario) === 'radius-access-accept-happy-path',
        'radius: invalid scenario'
      ),
      ...requireShape(
        asString(request?.code) === 'RADIUS_CODE_ACCESS_REQUEST',
        'radius: request code must be ACCESS_REQUEST'
      ),
      ...requireShape(
        asString(expected?.code) === 'RADIUS_CODE_ACCESS_ACCEPT',
        'radius: expected code must be ACCESS_ACCEPT'
      ),
      ...requireShape(
        request?.identifier === expected?.identifier,
        'radius: request/response identifier mismatch'
      ),
      ...requireShape(
        (asArray(request?.attributes)?.length ?? 0) > 0,
        'radius: request attributes missing'
      ),
      ...requireShape(
        (asArray(expected?.attributes)?.length ?? 0) > 0,
        'radius: expected attributes missing'
      ),
      ...requireShape((redactionRules?.length ?? 0) > 0, 'radius: redaction rules missing'),
      ...requireShape(
        (asArray(request?.attributes) ?? []).some((attr) => {
          const item = asObject(attr);
          return (
            asString(item?.type) === 'RADIUS_ATTRIBUTE_TYPE_USER_PASSWORD' &&
            asString(item?.value_b64) === 'REDACTED'
          );
        }),
        'radius: User-Password must be REDACTED'
      ),
    ];
    return rules;
  }

  if (rel.startsWith('acs/')) {
    const input = asObject(fixture.input);
    const inform = asObject(input?.inform);
    const base = asObject(inform?.base);
    const expect = asObject(fixture.expect);
    const informResponse = asObject(expect?.inform_response);
    const queued = asArray(informResponse?.queued_rpcs) ?? [];
    const rules = [
      ...requireShape(
        asString(fixture.case) === 'acs-bootstrap-inform-provisioning',
        'acs: invalid case'
      ),
      ...requireShape(base !== undefined, 'acs: nested InformRequestExtended.base missing'),
      ...requireShape(
        (asArray(base?.parameter_list)?.length ?? 0) > 0,
        'acs: parameter_list missing'
      ),
      ...requireShape(
        (asArray(inform?.events) ?? []).some((event) => {
          const item = asObject(event);
          return (
            asString(item?.eventCode) === '0 BOOTSTRAP' && typeof item?.commandKey === 'string'
          );
        }),
        'acs: bootstrap EventStruct missing'
      ),
      ...requireShape(queued.length === 3, 'acs: expected three provisioning RPCs'),
      ...requireShape(
        queued.every((rpc) => {
          const item = asObject(rpc);
          return ['SetParameterValues', 'GetParameterValues'].includes(
            asString(item?.method) ?? ''
          );
        }),
        'acs: unexpected RPC method'
      ),
      ...requireShape(expect?.device_provisioned === true, 'acs: device_provisioned must be true'),
      ...requireShape(
        (asArray(expect?.forbidden_in_logs)?.length ?? 0) > 0,
        'acs: forbidden_in_logs missing'
      ),
    ];
    return rules;
  }

  if (rel.startsWith('telemetry/')) {
    const envelope = asObject(fixture.envelope);
    const identity = asObject(envelope?.identity);
    const tenant = asObject(envelope?.tenant);
    const revision = asObject(envelope?.revision);
    const commandId = asObject(envelope?.commandId);
    const source = asObject(envelope?.source);
    const payload = asObject(envelope?.payload);
    const enrichment = asObject(envelope?.enrichment);
    const processing = asObject(envelope?.processing);
    const redaction = asObject(fixture.redaction);
    const rules = [
      ...requireShape(
        asString(fixture.fixtureId) === 'telemetry.flow_enrichment.synthetic.v1',
        'telemetry: invalid fixtureId'
      ),
      ...requireShape(
        redaction?.syntheticOnly === true &&
          redaction?.realSubscriberData === false &&
          redaction?.secretsPresent === false,
        'telemetry: redaction policy must be synthetic-only'
      ),
      ...requireShape(
        asString(identity?.nodeType) === 'telemetry-collector',
        'telemetry: invalid nodeType'
      ),
      ...requireShape(asString(tenant?.tenantId) !== undefined, 'telemetry: tenant missing'),
      ...requireShape(
        asString(revision?.value) !== undefined && asString(commandId?.value) !== undefined,
        'telemetry: revision/commandId missing'
      ),
      ...requireShape(
        asString(source?.type) === 'TELEMETRY_SOURCE_TYPE_FLOW',
        'telemetry: invalid source type'
      ),
      ...requireShape(
        asString(payload?.['@type']) ===
          'type.googleapis.com/moonwitness.isp.telemetry.v1.FlowRecord',
        'telemetry: invalid Any payload type'
      ),
      ...requireShape(
        asString(enrichment?.subscriberId) !== undefined &&
          asString(enrichment?.nasId) !== undefined,
        'telemetry: enrichment missing'
      ),
      ...requireShape(
        asString(processing?.stage) === 'enrichment',
        'telemetry: processing stage must be enrichment'
      ),
    ];
    return rules;
  }

  return [`unsupported fixture type: ${rel}`];
}

export function printReport(report: ConformanceReport): void {
  console.log('\n=== Conformance Validation Report ===');
  console.log(`Timestamp: ${report.timestamp}`);
  console.log(`Total fixtures: ${report.summary.total}`);
  console.log(`Passed: ${report.summary.passed}`);
  console.log(`Failed: ${report.summary.failed}`);
  console.log('');

  for (const result of report.fixtures) {
    const status = result.valid ? '✓ PASS' : '✗ FAIL';
    const shapeIssues = result.valid ? validateContractMessageShape(result.fixturePath) : [];
    const shapeOk = result.valid && shapeIssues.length === 0;
    console.log(`${shapeOk ? '✓ PASS' : status} ${result.fixturePath.replace(/\\/g, '/')}`);
    console.log(`  Schema: ${result.schemaPath.replace(/\\/g, '/')}`);
    if (!result.valid && result.errors) {
      for (const err of result.errors as Array<{ instancePath?: string; message?: string }>) {
        console.log(`  Error: ${err.instancePath || '(root)'} - ${err.message}`);
      }
    }
    for (const issue of shapeIssues) {
      console.log(`  Shape error: ${issue}`);
    }
  }
  console.log('\n=== End Report ===\n');
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('src/index.ts')) {
  const report = runConformance();
  printReport(report);
  const shapeFailures = report.fixtures.flatMap((r) => validateContractMessageShape(r.fixturePath));
  process.exit(report.summary.failed > 0 || shapeFailures.length > 0 ? 1 : 0);
}
