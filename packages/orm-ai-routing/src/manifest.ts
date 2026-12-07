import { defineAddon, ref, seed, type Addon } from '@moonwitness/orm';
import { ModelAccess } from '@moonwitness/orm-base';
import { AiProvider } from './models.js';
import { views } from './views.js';

/**
 * Rejects a second global provider with the same code.
 *
 * `unique: [['code', 'company']]` cannot express this: SQL treats NULLs as distinct, so every row
 * with a null company would be allowed to repeat a code. SQLite and PostgreSQL both support a
 * partial unique index, which is the portable way to say "at most one global row per code". The
 * hook runs inside the addon's install transaction, so a failing index rolls the install back
 * rather than leaving a half-protected table.
 */
const installProviderIdentityIndexes: NonNullable<Addon['setup']> = async (trx) => {
  await trx.raw('CREATE UNIQUE INDEX IF NOT EXISTS ?? ON ?? (??) WHERE ?? IS NULL', [
    'mw_uq_ai_provider_global_code',
    AiProvider.tableName,
    'code',
    'company_id',
  ]);
};

/**
 * The model catalog is operator data, not demo data. Only a global row is seeded, it is disabled,
 * and it points at loopback, so a fresh installation can be inspected without granting any egress.
 * Everything else an operator adds through the superadmin routes, which validate egress before a
 * row is written.
 */
export const manifest = defineAddon({
  name: 'ai-routing',
  version: '0.1.0',
  depends: ['base'],
  models: [AiProvider],
  setup: installProviderIdentityIndexes,
  data: [
    seed(AiProvider, 'ai.provider_local_loopback', {
      code: 'local_loopback',
      label: 'Loopback runner (disabled example)',
      retention: 'loopback',
      endpoint_host: '127.0.0.1',
      endpoint_port: 11434,
      endpoint_path: '/',
      priority: 100,
      cost_per_request: 0,
      enabled: false,
      review_notes:
        'Example row only. Leaving it disabled keeps every prompt on this machine until an operator enables a reviewed provider.',
    }),
    seed(ModelAccess, `ai-routing.access_superadmin_${AiProvider.modelName.replaceAll('.', '_')}`, {
      group: ref('base.group_superadmin'),
      model_name: AiProvider.modelName,
      read: true,
      create: true,
      write: true,
      unlink: true,
    }),
  ],
  views,
  menus: [
    {
      model: AiProvider.modelName,
      label: 'AI Providers',
      group: 'Technical',
      sequence: 495,
      developmentOnly: true,
    },
  ],
});
