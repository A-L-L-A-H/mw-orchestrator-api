import { defineModel, fields } from '@moonwitness/orm';
import { AiApiKey } from '@moonwitness/orm-ai-gateway';
import { Company } from '@moonwitness/orm-base';

/**
 * One settled routing attempt, recorded after the fact.
 *
 * This is a ledger, not mutable state. UPDATE and DELETE are rejected by triggers installed in
 * the addon's `setup`, so a bad actor with SQL access cannot rewrite history — the same guarantee
 * the knowledge add-on uses for witness records. Nothing here may become a credential: prompts
 * are represented only by a SHA-256 digest, and `request_digest` is hidden from model views.
 *
 * The outcome enum deliberately has more values than `LocalAiResult`: budget and breaker
 * short-circuits never open a socket, yet an operator still needs to see them. Keeping those in
 * the ledger is what makes "no requests" distinguishable from "requests that failed".
 *
 * The unique index on (company_id, request_id) enforces idempotency at the database level.
 * `usage_missing` flags a row where the provider did not return usage data and cost was estimated.
 */
export const AiUsageEvent = defineModel('ai.usage_event', {
  table: 'ai_usage_events',
  order: 'create_date desc, id desc',
  unique: [['company', 'request_id']],
  fields: {
    company: fields.belongsTo(Company, { required: true }),
    provider_slug: fields.string({ required: true, label: 'Provider' }),
    model_key: fields.string({ label: 'Model' }),
    outcome: fields.enum(
      [
        'generated',
        'timeout',
        'provider_unreachable',
        'invalid_response',
        'budget_exhausted',
        'breaker_open',
        'pricing_unavailable',
      ],
      { required: true, label: 'Outcome' }
    ),
    duration_ms: fields.integer({ required: true, label: 'Duration (ms)' }),
    // DEPRECATED since 0.3.0: use cost_micros instead. Will be removed in v2.
    // Kept for legacy read compatibility only. Gateway writes cost_micros and sets cost_unit=0.
    cost_unit: fields.integer({ required: true, default: 0, label: 'Cost unit (deprecated)' }),
    // Gateway billing columns intentionally remain nullable: legacy/local AI events do not have a
    // gateway request id, key, or token count. The key foreign key preserves tenant-safe attribution.
    api_key: fields.belongsTo(AiApiKey, { label: 'API key' }),
    request_id: fields.string({ label: 'Request ID' }),
    prompt_tokens: fields.integer({ label: 'Prompt tokens' }),
    completion_tokens: fields.integer({ label: 'Completion tokens' }),
    cost_micros: fields.integer({ required: true, default: 0, label: 'Cost (micros)' }),
    // SHA-256 of the prompt, never the prompt and never an HMAC: there is no key here that would
    // survive a database export, so pretending to have a secret MAC would be misleading.
    request_digest: fields.string({ pattern: '^[a-f0-9]{64}$', hidden: true }),
    // True when the provider did not return usage and cost was estimated.
    usage_missing: fields.boolean({ default: false, label: 'Usage missing' }),
  },
});
