import { defineModel, fields } from '@moonwitness/orm';
import { Company } from '@moonwitness/orm-base';

/**
 * One reviewable AI provider row in the global model catalog.
 *
 * The catalog is global: a row without a company is available to every tenant, and a row with a
 * company overrides the global row with the same `code` for that tenant only. Keeping both in a
 * single table avoids a parallel per-tenant schema, and a nullable foreign key means adding the
 * override column later would not have required a data migration.
 *
 * No column here can hold a credential. `secret_ref` names an environment variable, exactly like
 * `integration.webhook_endpoint.secret_ref`, so the catalog can be read, exported, and reviewed
 * without disclosing anything.
 *
 * The `(code, company)` unique index does not protect the global row: SQL treats NULLs as
 * distinct, so two rows with `company_id IS NULL` both pass. The partial index created in the
 * addon's `setup` closes that gap, and it is the only way to guarantee it in both SQLite and
 * PostgreSQL without a sentinel company row.
 */
export const AiProvider = defineModel('ai.provider', {
  table: 'ai_providers',
  order: 'priority asc, code asc',
  unique: [['code', 'company']],
  fields: {
    code: fields.string({
      required: true,
      pattern: '^[a-z][a-z0-9_]{1,39}$',
      label: 'Code',
      help: 'Stable identifier used for routing order, logs, and the local runtime configuration.',
    }),
    label: fields.string({ required: true, label: 'Label' }),
    company: fields.belongsTo(Company, {
      label: 'Company',
      help: 'Leave empty for a global provider; set it to override the global row of the same code.',
    }),
    retention: fields.enum(['loopback', 'third_party'], {
      required: true,
      default: 'loopback',
      label: 'Data retention',
      help: 'loopback keeps prompts on this machine; third_party leaves it and needs an allowlist.',
    }),
    endpoint_host: fields.string({
      required: true,
      pattern: '^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$',
      label: 'Endpoint host',
      help: 'Host name only: no scheme, no port, no credentials, no path.',
    }),
    endpoint_port: fields.integer({ required: true, default: 443, label: 'Endpoint port' }),
    endpoint_path: fields.string({ required: true, default: '/', label: 'Endpoint path' }),
    dialect: fields.enum(['moonwitness', 'openai'], {
      required: true,
      default: 'openai',
      label: 'Wire dialect',
      help: 'openai posts to /v1/chat/completions with messages; moonwitness posts to /v1/generate with a prompt.',
    }),
    model: fields.string({ label: 'Model' }),
    // Named `response_limit`, not `max_tokens`: a column whose name reads like a secret is
    // exactly what the credential guard rejects, and the guard is right to keep that rule blunt.
    // This bounds the *reply* length the provider may return; it carries no authority.
    response_limit: fields.integer({
      label: 'Response limit',
      help: 'Optional cap on reply length in tokens; leave empty to accept the provider default.',
    }),
    priority: fields.integer({ required: true, default: 100, label: 'Priority' }),
    cost_per_request: fields.integer({ required: true, default: 0, label: 'Cost per request' }),
    secret_ref: fields.string({
      pattern: '^MW_AI_SECRET_[A-Z0-9_]{1,80}$',
      label: 'Secret reference',
      help: 'Environment variable name only; the key itself is never stored in the database.',
    }),
    secret_vault_path: fields.string({
      label: 'Encrypted vault path',
      help: 'Path to the AES-256-GCM vault file when the provider key was imported from a Magpie backup (ADR 0007).',
    }),
    enabled: fields.boolean({ required: true, default: false, label: 'Enabled' }),
    review_notes: fields.text({ label: 'Review notes' }),
  },
});
