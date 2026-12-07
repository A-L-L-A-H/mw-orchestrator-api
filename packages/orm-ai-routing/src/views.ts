import { defineView } from '@moonwitness/orm';
import { AiProvider } from './models.js';

export const views = [
  defineView(AiProvider, {
    title: 'AI Providers',
    list: {
      columns: [
        'code',
        'label',
        'company',
        'retention',
        'dialect',
        'endpoint_host',
        'priority',
        'enabled',
      ],
      order: 'priority asc, code asc',
    },
    form: {
      sections: [
        { title: 'Identity', fields: ['code', 'label', 'company', 'enabled'] },
        {
          title: 'Endpoint',
          fields: [
            'dialect',
            'endpoint_host',
            'endpoint_port',
            'endpoint_path',
            'model',
            'response_limit',
          ],
        },
        { title: 'Routing', fields: ['priority', 'cost_per_request'] },
        { title: 'Review', fields: ['retention', 'secret_ref', 'review_notes'] },
      ],
    },
    search: {
      fields: ['code', 'label', 'endpoint_host'],
      filters: [
        { label: 'Enabled', domain: [['enabled', '=', true]] },
        { label: 'Leaves this machine', domain: [['retention', '=', 'third_party']] },
      ],
    },
  }),
];
