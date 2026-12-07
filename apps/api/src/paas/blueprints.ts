import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { redactSensitiveText } from './coolify-driver.js';

/**
 * Canonical PaaS blueprint slugs shipped as platform-global seeds.
 *
 * Kept in code so provisioning, the Board catalog, and tests agree on the exact identifier
 * set without parsing JSON at import time.
 */
export const PAAS_BLUEPRINT_SLUGS = [
  'gowa-whatsapp',
  'garage-s3',
  'nextjs-app',
  'fastify-postgres',
] as const;

export type PaasBlueprintSlug = (typeof PAAS_BLUEPRINT_SLUGS)[number];

/** Category of workload a blueprint provisions. Mirrors `paas.blueprint.category`. */
export type PaasBlueprintCategory = 'app' | 'compose' | 'database' | 'messaging' | 'storage';

/** One declared parameter of a blueprint. Carries no value - only shape and secrecy. */
export interface PaasBlueprintParameter {
  readonly key: string;
  readonly is_secret: boolean;
}

/** Parsed row shape used by the resolver and validator. */
export interface PaasBlueprintSpec {
  readonly slug: string;
  readonly label: string;
  readonly category: PaasBlueprintCategory;
  readonly driverCompatibility: string;
  readonly templateSpec: Readonly<Record<string, unknown>>;
  readonly capabilities: readonly string[];
  readonly defaultPort: number | null;
  readonly healthcheck: Readonly<Record<string, unknown>>;
  readonly parameters: readonly PaasBlueprintParameter[];
  readonly enabled: boolean;
}

/**
 * Typed failure raised by blueprint resolution, validation, or rendering.
 * `statusCode` maps directly to an HTTP response.
 */
export class PaasBlueprintError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string
  ) {
    super(message);
    this.name = 'PaasBlueprintError';
  }
}

const SLUG_PATTERN = /^[a-z][a-z0-9_-]{1,59}$/u;
const PLACEHOLDER_PATTERN = /\{([a-z][a-z0-9_]{0,63})\}/gu;
const MAX_TEMPLATE_BYTES = 131_072;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function parseJsonObject(raw: string, label: string, slug: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PaasBlueprintError(
      `Blueprint '${slug}' has an invalid ${label} JSON document`,
      500,
      'BLUEPRINT_INVALID'
    );
  }
  const record = asRecord(parsed);
  if (!record) {
    throw new PaasBlueprintError(
      `Blueprint '${slug}' ${label} must be a JSON object`,
      500,
      'BLUEPRINT_INVALID'
    );
  }
  return record;
}

/**
 * Parses a stored blueprint row into a validated spec.
 *
 * Fails closed: a malformed row raises `BLUEPRINT_INVALID` rather than being silently
 * coerced, because a broken template could otherwise provision an unintended stack.
 */
export function parseBlueprintRow(row: {
  readonly slug: unknown;
  readonly label: unknown;
  readonly category: unknown;
  readonly driver_compatibility: unknown;
  readonly template_spec: unknown;
  readonly capabilities: unknown;
  readonly default_port: unknown;
  readonly healthcheck: unknown;
  readonly parameter_schema: unknown;
  readonly enabled: unknown;
}): PaasBlueprintSpec {
  const slug = String(row.slug);
  if (!SLUG_PATTERN.test(slug)) {
    throw new PaasBlueprintError(
      `Blueprint slug '${slug}' does not match ${SLUG_PATTERN.source}`,
      500,
      'BLUEPRINT_INVALID'
    );
  }

  const templateRaw = String(row.template_spec ?? '{}');
  if (Buffer.byteLength(templateRaw, 'utf8') > MAX_TEMPLATE_BYTES) {
    throw new PaasBlueprintError(
      `Blueprint '${slug}' template spec exceeds ${MAX_TEMPLATE_BYTES} bytes`,
      500,
      'BLUEPRINT_INVALID'
    );
  }

  const rawParameters = String(row.parameter_schema ?? '[]');
  let parameterList: unknown;
  try {
    parameterList = JSON.parse(rawParameters);
  } catch {
    throw new PaasBlueprintError(
      `Blueprint '${slug}' has an invalid parameter schema JSON document`,
      500,
      'BLUEPRINT_INVALID'
    );
  }
  if (!Array.isArray(parameterList)) {
    throw new PaasBlueprintError(
      `Blueprint '${slug}' parameter schema must be a JSON array`,
      500,
      'BLUEPRINT_INVALID'
    );
  }

  const parameters: PaasBlueprintParameter[] = [];
  const seenKeys = new Set<string>();
  for (const entry of parameterList) {
    const record = asRecord(entry);
    const key = record ? record.key : undefined;
    if (typeof key !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/u.test(key)) {
      throw new PaasBlueprintError(
        `Blueprint '${slug}' has a parameter entry with an invalid key`,
        500,
        'BLUEPRINT_INVALID'
      );
    }
    if (seenKeys.has(key)) {
      throw new PaasBlueprintError(
        `Blueprint '${slug}' declares parameter '${key}' more than once`,
        500,
        'BLUEPRINT_INVALID'
      );
    }
    seenKeys.add(key);
    parameters.push({ key, is_secret: record?.is_secret === true });
  }

  const defaultPortRaw = row.default_port;
  const defaultPort =
    typeof defaultPortRaw === 'number' && Number.isInteger(defaultPortRaw) && defaultPortRaw > 0
      ? defaultPortRaw
      : null;

  const capabilityList: unknown = (() => {
    try {
      return JSON.parse(String(row.capabilities ?? '[]'));
    } catch {
      return [];
    }
  })();

  return {
    slug,
    label: String(row.label),
    category: String(row.category) as PaasBlueprintCategory,
    driverCompatibility: String(row.driver_compatibility),
    templateSpec: parseJsonObject(templateRaw, 'template spec', slug),
    capabilities: asStringArray(capabilityList),
    defaultPort,
    healthcheck: parseJsonObject(String(row.healthcheck ?? '{}'), 'healthcheck', slug),
    parameters,
    enabled: row.enabled === true || row.enabled === 1,
  };
}

/**
 * Collects every `{placeholder}` token referenced anywhere inside a template spec.
 *
 * Secret values never appear in a template; this is how the provisioner learns which
 * parameters the operator must supply.
 */
export function collectTemplatePlaceholders(templateSpec: unknown): string[] {
  const found = new Set<string>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 32) return;
    if (typeof value === 'string') {
      for (const match of value.matchAll(PLACEHOLDER_PATTERN)) {
        const token = match[1];
        if (token) found.add(token);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    const record = asRecord(value);
    if (record) {
      for (const key of Object.keys(record)) {
        visit(record[key], depth + 1);
      }
    }
  };
  visit(templateSpec, 0);
  return [...found].sort();
}

/**
 * Validates operator-supplied parameter values against a blueprint's declared schema.
 *
 * Fail-closed rules:
 * - Every token used by the template must be supplied.
 * - Every supplied key must be declared (no extra keys).
 * - Every declared secret must be supplied, even when it is not a template placeholder.
 * - A secret value must never be empty.
 * - Declared secrets that are not template placeholders are retained for idempotency
 *   fingerprinting without being rendered into the upstream template.
 *
 * @returns The validated value map, keyed by placeholder token.
 * @throws PaasBlueprintError with statusCode 400 on any violation
 */
export function validateBlueprintParameters(
  spec: PaasBlueprintSpec,
  supplied: Readonly<Record<string, unknown>>
): Readonly<Record<string, string>> {
  const declared = new Map(spec.parameters.map((parameter) => [parameter.key, parameter]));
  const required = collectTemplatePlaceholders(spec.templateSpec);
  const requiredSet = new Set(required);

  const extra = Object.keys(supplied).filter((key) => !declared.has(key) && !requiredSet.has(key));
  if (extra.length > 0) {
    throw new PaasBlueprintError(
      `Blueprint '${spec.slug}' does not accept parameter(s): ${extra.join(', ')}`,
      400,
      'BLUEPRINT_UNKNOWN_PARAMETER'
    );
  }

  const resolved: Record<string, string> = {};
  for (const key of required) {
    const raw = supplied[key];
    if (raw === undefined || raw === null) {
      throw new PaasBlueprintError(
        `Blueprint '${spec.slug}' is missing required parameter '${key}'`,
        400,
        'BLUEPRINT_MISSING_PARAMETER'
      );
    }
    if (typeof raw !== 'string') {
      throw new PaasBlueprintError(
        `Blueprint '${spec.slug}' parameter '${key}' must be a string`,
        400,
        'BLUEPRINT_INVALID_PARAMETER'
      );
    }
    if (raw.length === 0) {
      throw new PaasBlueprintError(
        `Blueprint '${spec.slug}' parameter '${key}' must not be empty`,
        400,
        'BLUEPRINT_INVALID_PARAMETER'
      );
    }
    resolved[key] = raw;
  }

  for (const parameter of spec.parameters) {
    if (!parameter.is_secret) continue;
    const raw = supplied[parameter.key];
    if (raw === undefined || raw === null) {
      throw new PaasBlueprintError(
        `Blueprint '${spec.slug}' is missing declared secret parameter '${parameter.key}'`,
        400,
        'BLUEPRINT_MISSING_PARAMETER'
      );
    }
    if (typeof raw !== 'string' || raw.length === 0) {
      throw new PaasBlueprintError(
        `Blueprint '${spec.slug}' parameter '${parameter.key}' must not be empty`,
        400,
        'BLUEPRINT_INVALID_PARAMETER'
      );
    }
    resolved[parameter.key] ??= raw;
  }

  return resolved;
}

/**
 * Renders a blueprint template by substituting every `{token}` with its supplied value.
 *
 * Fails closed on an unresolved token so a literal `{secret}` can never reach an upstream
 * PaaS as a real credential placeholder.
 *
 * @throws PaasBlueprintError when a token has no supplied value
 */
export function resolveBlueprintTemplate(
  spec: PaasBlueprintSpec,
  values: Readonly<Record<string, string>>
): Readonly<Record<string, unknown>> {
  const unresolved: string[] = [];
  const substitute = (value: unknown, depth: number): unknown => {
    if (depth > 32) return value;
    if (typeof value === 'string') {
      return value.replace(PLACEHOLDER_PATTERN, (_match, token: string) => {
        const replacement = values[token];
        if (replacement === undefined) {
          unresolved.push(token);
          return _match;
        }
        return replacement;
      });
    }
    if (Array.isArray(value)) return value.map((item) => substitute(item, depth + 1));
    const record = asRecord(value);
    if (record) {
      const output: Record<string, unknown> = {};
      for (const key of Object.keys(record)) {
        output[key] = substitute(record[key], depth + 1);
      }
      return output;
    }
    return value;
  };

  const rendered = substitute(spec.templateSpec, 0);
  if (unresolved.length > 0) {
    const unique = [...new Set(unresolved)].sort();
    throw new PaasBlueprintError(
      `Blueprint '${spec.slug}' template references unresolved placeholder(s): ${unique.join(', ')}`,
      400,
      'BLUEPRINT_UNRESOLVED_PLACEHOLDER'
    );
  }
  const record = asRecord(rendered);
  if (!record) {
    throw new PaasBlueprintError(
      `Blueprint '${spec.slug}' rendered template is not a JSON object`,
      500,
      'BLUEPRINT_INVALID'
    );
  }
  return record;
}

/**
 * Loads an enabled blueprint by slug, scoped to the platform-global catalog or a tenant.
 *
 * Tenant-scoped blueprints win over global ones so an operator can override a seed safely.
 *
 * @throws PaasBlueprintError with statusCode 404 when no enabled blueprint matches
 */
export async function loadBlueprint(
  db: Knex,
  slug: string,
  companyId: number | null
): Promise<PaasBlueprintSpec> {
  if (!SLUG_PATTERN.test(slug)) {
    throw new PaasBlueprintError(`Invalid blueprint slug '${slug}'`, 400, 'BLUEPRINT_INVALID');
  }

  const row = await db('paas_blueprints')
    .where({ slug })
    .where((builder) => {
      builder.whereNull('company_id');
      if (companyId !== null) builder.orWhere({ company_id: companyId });
    })
    .where({ enabled: true })
    .orderByRaw('CASE WHEN company_id IS NULL THEN 1 ELSE 0 END ASC')
    .first();

  if (!row) {
    throw new PaasBlueprintError(
      `Blueprint '${slug}' was not found or is disabled`,
      404,
      'BLUEPRINT_NOT_FOUND'
    );
  }

  return parseBlueprintRow(row as Parameters<typeof parseBlueprintRow>[0]);
}

/**
 * Lists enabled blueprints visible to a tenant (global plus tenant-scoped).
 */
export async function listBlueprints(
  db: Knex,
  companyId: number | null
): Promise<readonly PaasBlueprintSpec[]> {
  const rows = await db('paas_blueprints')
    .where((builder) => {
      builder.whereNull('company_id');
      if (companyId !== null) builder.orWhere({ company_id: companyId });
    })
    .where({ enabled: true })
    .orderBy('slug', 'asc');

  const specs: PaasBlueprintSpec[] = [];
  for (const row of rows) {
    try {
      specs.push(parseBlueprintRow(row as Parameters<typeof parseBlueprintRow>[0]));
    } catch {
      // A single corrupt catalog row must not hide the rest of the catalog.
      continue;
    }
  }
  return specs;
}

/**
 * Builds a deterministic, redaction-safe fingerprint for a rendered template.
 *
 * Used as the idempotency input so a repeated provision with identical parameters maps to
 * the same command id, while a changed parameter produces a new one.
 */
export function blueprintCommandId(
  slug: string,
  connectorId: number,
  targetProject: string,
  targetEnvironment: string,
  values: Readonly<Record<string, string>>
): string {
  const canonical = JSON.stringify({
    slug,
    connectorId,
    targetProject,
    targetEnvironment,
    values: Object.keys(values)
      .sort()
      .map((key) => [
        key,
        createHash('sha256')
          .update(values[key] ?? '')
          .digest('hex'),
      ]),
  });
  return `paas_provision_${createHash('sha256').update(canonical).digest('hex').slice(0, 40)}`;
}

/**
 * Produces a redacted error summary suitable for `paas_provision_jobs.error_summary`.
 */
export function summarizeProvisionError(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : 'Provisioning failed';
  return redactSensitiveText(message).slice(0, 2000);
}
