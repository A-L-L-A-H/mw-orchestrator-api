import { defineModel, fields } from '@moonwitness/orm';
import { Company } from '@moonwitness/orm-base';

/**
 * Billing state for the public gateway.
 *
 * Three tables, one reason each: a customer needs a credential, a period needs a hard ceiling, and
 * a request needs a price. Keeping them apart from `ai_providers` is deliberate. A provider row
 * answers "may we call this host"; these rows answer "who is paying and how much is left", and the
 * two questions have different owners, different review rules, and different retention.
 *
 * Every money column is an integer count of micros (1e-6 of the billing currency). A float would
 * round differently on two machines, and an amount that cannot be reproduced cannot be reconciled
 * against an invoice. Timestamps are ISO-8601 UTC strings, matching the rest of this repository;
 * lexicographic order on that format is chronological order, so range queries stay index-friendly.
 */

/**
 * One customer credential.
 *
 * `hash` is the only place a key exists after issuance, and it is hidden from every model view.
 * `prefix` is the first twelve characters of the raw key, stored so support can identify a key in
 * a log line without ever seeing the secret. Nothing in this row can be replayed into a working
 * credential: SHA-256 of the raw value is not the raw value.
 *
 * `scopes` is a comma-separated allowlist of provider codes. Empty means every model the company
 * can already see; a non-empty value narrows it further. It is text rather than a join table
 * because the gateway reads it once per request and never queries it by value.
 */
export const AiApiKey = defineModel('ai.api_key', {
  table: 'ai_api_keys',
  order: 'create_date desc, id desc',
  unique: [['hash']],
  fields: {
    company: fields.belongsTo(Company, { required: true, label: 'Company' }),
    name: fields.string({ required: true, label: 'Name' }),
    // Twelve characters: the eight-character scheme prefix plus four of the secret. Enough to
    // recognise a key in a support ticket, far too little to reconstruct one.
    prefix: fields.string({
      required: true,
      pattern: '^mw_live_[A-Za-z0-9_-]{4}$',
      label: 'Key prefix',
      help: 'Displayable fragment of the key. The rest of the key is never stored.',
    }),
    hash: fields.string({
      required: true,
      pattern: '^[a-f0-9]{64}$',
      hidden: true,
      label: 'Key hash',
      help: 'SHA-256 of the raw key. Hidden from every view and never returned by an API.',
    }),
    scopes: fields.text({
      label: 'Model scopes',
      help: 'Comma-separated provider codes. Empty allows every model the company can see.',
    }),
    rate_limit_rpm: fields.integer({ label: 'Requests per minute' }),
    concurrency_limit: fields.integer({ label: 'Concurrent requests' }),
    expires_at: fields.string({ label: 'Expires at' }),
    revoked_at: fields.string({ label: 'Revoked at' }),
    last_used_at: fields.string({ label: 'Last used at' }),
    // Opaque actor reference. A foreign key to the account table would tie billing rows to an auth
    // schema that has already changed shape once; the audit trail only needs "who", not a join.
    created_by: fields.string({ label: 'Created by' }),
  },
});

/**
 * The spend ceiling for one company in one period.
 *
 * `reserved_micros` is raised before a request is dispatched and corrected after it settles.
 * A crash between those two points leaves the reserve spent. That asymmetry is the point: the
 * failure mode we refuse is a customer running past the cap because a process died, not a
 * customer losing a fraction of a cent because one did.
 *
 * The counter is a row, not a query over `ai_usage_events`. Summing the ledger on every request
 * would make the cheapest operation in the gateway the most expensive one.
 */
export const AiQuotaPeriod = defineModel('ai.quota_period', {
  table: 'ai_quota_periods',
  order: 'period_start desc',
  unique: [['company', 'period_start']],
  fields: {
    company: fields.belongsTo(Company, { required: true, label: 'Company' }),
    period_start: fields.string({ required: true, label: 'Period start' }),
    period_end: fields.string({ required: true, label: 'Period end' }),
    limit_micros: fields.integer({ required: true, default: 0, label: 'Limit (micros)' }),
    reserved_micros: fields.integer({ required: true, default: 0, label: 'Reserved (micros)' }),
    used_micros: fields.integer({ required: true, default: 0, label: 'Used (micros)' }),
    state: fields.enum(['open', 'exhausted'], {
      required: true,
      default: 'open',
      label: 'State',
      help: 'exhausted is set when used reaches the limit and is not cleared by a correction.',
    }),
  },
});

/**
 * The price of one model, effective from one instant.
 *
 * `effective_from` makes price a function of when the request happened, not when the invoice was
 * produced. Raising a price therefore never rewrites a period that already closed, and a disputed
 * invoice can be recomputed from the exact rows that were in force.
 *
 * `markup_bps` is basis points over the provider cost, so a margin change is a data change rather
 * than a deploy. Input and output are separate columns because providers price them differently
 * and a single blended rate would hide that on every invoice.
 */
export const AiModelPrice = defineModel('ai.model_price', {
  table: 'ai_model_prices',
  order: 'effective_from desc, provider_code asc, model asc',
  unique: [['provider_code', 'model', 'effective_from']],
  fields: {
    provider_code: fields.string({
      required: true,
      pattern: '^[a-z][a-z0-9_]{1,39}$',
      label: 'Provider code',
      help: 'Matches ai_providers.code so a price row can be joined to the catalog by code.',
    }),
    model: fields.string({ required: true, label: 'Model' }),
    input_micros_per_1k: fields.integer({
      required: true,
      default: 0,
      label: 'Input micros per 1k tokens',
    }),
    output_micros_per_1k: fields.integer({
      required: true,
      default: 0,
      label: 'Output micros per 1k tokens',
    }),
    markup_bps: fields.integer({ required: true, default: 0, label: 'Markup (basis points)' }),
    effective_from: fields.string({ required: true, label: 'Effective from' }),
  },
});

/**
 * Company-level switch for routing telemetry.
 *
 * The row is absent by default, which is read as "no request logs". A tenant has to ask for the
 * feature before any metadata is written, and the retention is part of the same row so an
 * operator cannot enable logging while silently keeping it forever.
 */
export const AiGatewaySetting = defineModel('ai.gateway_setting', {
  table: 'ai_gateway_settings',
  order: 'company_id desc',
  unique: [['company']],
  fields: {
    company: fields.belongsTo(Company, { required: true, label: 'Company' }),
    request_logs_enabled: fields.boolean({
      required: true,
      default: false,
      label: 'Request logs enabled',
    }),
    retention_days: fields.integer({
      required: true,
      default: 30,
      label: 'Request log retention (days)',
    }),
  },
});

/**
 * Metadata from one routing attempt. There is deliberately no prompt, response text, or header
 * column: opting in must not turn a debugging aid into a copy of customer content.
 *
 * `request_digest` is the router's SHA-256 of the prompt. It correlates a log row with a usage
 * row without storing the prompt itself, and it is the only identifier shared by both tables.
 *
 * `request_id` is the gateway's `chatcmpl-...` id so a client-visible request can be traced to the
 * attempts behind it. `status` is the HTTP status the gateway returned for that attempt.
 */
export const AiRequestLog = defineModel('ai.request_log', {
  table: 'ai_request_logs',
  order: 'create_date desc, id desc',
  fields: {
    company: fields.belongsTo(Company, { required: true, label: 'Company' }),
    request_id: fields.string({ label: 'Request id' }),
    request_digest: fields.string({ required: true, label: 'Request digest', hidden: true }),
    provider_code: fields.string({ required: true, label: 'Provider code' }),
    attempt: fields.integer({ required: true, default: 1, label: 'Attempt' }),
    outcome: fields.enum(['generated', 'failed'], { required: true, label: 'Outcome' }),
    error_class: fields.enum(
      ['timeout', 'provider_unreachable', 'invalid_response', 'budget_exhausted', 'breaker_open'],
      { label: 'Error class' }
    ),
    status: fields.integer({ label: 'HTTP status' }),
    latency_ms: fields.integer({ required: true, default: 0, label: 'Latency (ms)' }),
  },
});

/**
 * One fixed 60-second request window for an API key.
 *
 * The row is shared by every API replica. A `Map` in the gateway process would multiply the
 * limit by the replica count and reset it on every restart; this row does neither. `company_id`
 * is kept for parity with the other gateway tables and for a future admin view, but enforcement
 * is by `key_id` alone.
 */
export const AiRateLimitWindow = defineModel('ai.rate_limit_window', {
  table: 'ai_rate_limit_windows',
  order: 'window_start desc',
  unique: [['key', 'window_start']],
  fields: {
    key: fields.belongsTo(AiApiKey, { required: true, label: 'API key' }),
    company: fields.belongsTo(Company, { required: true, label: 'Company' }),
    window_start: fields.string({ required: true, label: 'Window start' }),
    request_count: fields.integer({ required: true, default: 0, label: 'Request count' }),
  },
});

/**
 * One live in-flight request holding a concurrency slot.
 *
 * Slots are deleted on release, so the table is normally empty. A pod killed mid-request cannot
 * release its row, so `acquired_at` gives the cleanup job a deterministic cutoff for stale slots.
 */
export const AiConcurrencySlot = defineModel('ai.concurrency_slot', {
  table: 'ai_concurrency_slots',
  order: 'acquired_at desc',
  unique: [['key', 'slot_id']],
  fields: {
    key: fields.belongsTo(AiApiKey, { required: true, label: 'API key' }),
    company: fields.belongsTo(Company, { required: true, label: 'Company' }),
    slot_id: fields.string({ required: true, label: 'Slot id' }),
    acquired_at: fields.string({ required: true, label: 'Acquired at' }),
  },
});
