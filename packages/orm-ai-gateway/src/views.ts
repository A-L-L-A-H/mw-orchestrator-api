import { defineView } from '@moonwitness/orm';
import { AiApiKey, AiModelPrice, AiQuotaPeriod } from './models.js';

/**
 * Operator views for the billing tables.
 *
 * `hash` is absent from every list and every form. A view is a rendering surface, and the one
 * column that can authenticate a customer must not have a rendering. Rotating a key is the
 * supported repair; reading one back is not a feature this addon offers.
 */
export const views = [
  defineView(AiApiKey, {
    title: 'Gateway API keys',
    list: {
      columns: ['name', 'company', 'prefix', 'scopes', 'last_used_at', 'revoked_at'],
      order: 'create_date desc, id desc',
    },
    form: {
      sections: [
        { title: 'Identity', fields: ['name', 'company', 'scopes', 'created_by'] },
        { title: 'Limits', fields: ['rate_limit_rpm', 'concurrency_limit', 'expires_at'] },
        { title: 'Lifecycle', fields: ['revoked_at', 'last_used_at'] },
      ],
    },
    search: {
      fields: ['name', 'prefix'],
      filters: [
        { label: 'Active', domain: [['revoked_at', 'is null', null]] },
        { label: 'Revoked', domain: [['revoked_at', 'is not null', null]] },
      ],
    },
  }),
  defineView(AiQuotaPeriod, {
    title: 'Gateway quota periods',
    list: {
      columns: ['company', 'period_start', 'period_end', 'limit_micros', 'used_micros', 'state'],
      order: 'period_start desc',
    },
    form: {
      sections: [
        { title: 'Period', fields: ['company', 'period_start', 'period_end'] },
        {
          title: 'Amounts (micros)',
          fields: ['limit_micros', 'reserved_micros', 'used_micros', 'state'],
        },
      ],
    },
    search: {
      fields: ['company'],
      filters: [
        { label: 'Open', domain: [['state', '=', 'open']] },
        { label: 'Exhausted', domain: [['state', '=', 'exhausted']] },
      ],
    },
  }),
  defineView(AiModelPrice, {
    title: 'Gateway model prices',
    list: {
      columns: [
        'provider_code',
        'model',
        'input_micros_per_1k',
        'output_micros_per_1k',
        'markup_bps',
        'effective_from',
      ],
      order: 'effective_from desc, provider_code asc, model asc',
    },
    form: {
      sections: [
        { title: 'Target', fields: ['provider_code', 'model'] },
        {
          title: 'Amounts (micros per 1k tokens)',
          fields: ['input_micros_per_1k', 'output_micros_per_1k', 'markup_bps'],
        },
        { title: 'Validity', fields: ['effective_from'] },
      ],
    },
    search: {
      fields: ['provider_code', 'model'],
    },
  }),
];
