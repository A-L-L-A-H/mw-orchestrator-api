import { defineAddon, ref, seed, type Addon } from '@moonwitness/orm';
import { ModelAccess } from '@moonwitness/orm-base';
import {
  PaasActionLog,
  PaasBlueprint,
  PaasConnector,
  PaasProvisionJob,
  PaasWorkload,
} from './models.js';
import { views } from './views.js';

/**
 * Guarantees at most one platform-global connector (`company_id IS NULL`) per `code`.
 * Matches SQLite and PostgreSQL partial-index semantics cleanly inside the install transaction.
 */
const installPaasIdentityIndexes: NonNullable<Addon['setup']> = async (trx) => {
  await trx.raw('CREATE UNIQUE INDEX IF NOT EXISTS ?? ON ?? (??) WHERE ?? IS NULL', [
    'mw_uq_paas_connector_global_code',
    PaasConnector.tableName,
    'code',
    'company_id',
  ]);
  await trx.raw('CREATE UNIQUE INDEX IF NOT EXISTS ?? ON ?? (??) WHERE ?? IS NULL', [
    'mw_uq_paas_blueprint_global_slug',
    PaasBlueprint.tableName,
    'slug',
    'company_id',
  ]);
};

/**
 * Baseline global blueprints from ADR 0009.
 *
 * Zero-secret invariant: `template_spec` may only reference secret material through
 * `{placeholder_token}` values, and `parameter_schema` entries carry only `key` and
 * `is_secret` flags - never values.
 */
export const manifest = defineAddon({
  name: 'paas',
  version: '1.0.0',
  depends: ['base'],
  models: [PaasConnector, PaasWorkload, PaasBlueprint, PaasProvisionJob, PaasActionLog],
  setup: installPaasIdentityIndexes,
  data: [
    seed(PaasConnector, 'paas.connector_local_coolify_example', {
      code: 'local_coolify',
      label: 'Local Coolify v4 (disabled example)',
      driver: 'coolify',
      scheme: 'http',
      endpoint_host: '127.0.0.1',
      endpoint_port: 8000,
      endpoint_path: '/api/v1',
      retention: 'loopback',
      enabled: false,
      connection_status: 'untested',
      notes:
        'Safe disabled example pointing to loopback. Operators configure a real host/IP and credential reference or encrypted vault entry before enabling.',
    }),
    seed(PaasBlueprint, 'paas.blueprint_gowa_whatsapp', {
      slug: 'gowa-whatsapp',
      label: 'GoWA WhatsApp',
      category: 'messaging',
      driver_compatibility: 'coolify',
      template_spec:
        '{"version":"3.15","services":{"gowa":{"image":"aldinokemot/goWA:latest","ports":["3000:3000"],"environment":{"WHATSAPP_PASSWORD":"{gowa_password}","WHATSAPP_PHONE_NUMBER":"{gowa_phone_number}"},"resources":{"limits":{"cpus":"1.0","memory":"1G"}},"healthcheck":{"test":["CMD","wget","--spider","http://localhost:3000/health"],"interval":"30s","retries":3}}}}',
      capabilities: '["compose","private_network"]',
      default_port: 3000,
      healthcheck: '{"type":"http","path":"/health","port":3000}',
      parameter_schema:
        '[{"key":"gowa_password","is_secret":true},{"key":"gowa_phone_number","is_secret":false}]',
      enabled: true,
      notes: 'WhatsApp gateway stack; credentials are injected from the vault at provision time.',
    }),
    seed(PaasBlueprint, 'paas.blueprint_garage_s3', {
      slug: 'garage-s3',
      label: 'Garage S3',
      category: 'storage',
      driver_compatibility: 'coolify',
      template_spec:
        '{"version":"3.15","services":{"garage":{"image":"deuxfleurs/garage:v1.0.1","ports":["3900:3900"],"environment":{"GARAGE_RPC_SECRET":"{minio_root_password}","GARAGE_S3_ACCESS_KEY_ID":"{s3_access_key_id}","GARAGE_S3_SECRET_ACCESS_KEY":"{s3_secret_access_key}"},"volumes":["garage-data:/var/lib/garage"],"resources":{"limits":{"cpus":"1.0","memory":"1G"}},"healthcheck":{"test":["CMD","wget","--spider","http://localhost:3900/health"],"interval":"30s","retries":3}}},"volumes":{"garage-data":{}}}',
      capabilities: '["compose","private_network","persistent_volume"]',
      default_port: 3900,
      healthcheck: '{"type":"http","path":"/health","port":3900}',
      parameter_schema:
        '[{"key":"minio_root_password","is_secret":true},{"key":"s3_access_key_id","is_secret":true},{"key":"s3_secret_access_key","is_secret":true}]',
      enabled: true,
      notes: 'S3-compatible object storage stack backed by a persistent volume.',
    }),
    seed(PaasBlueprint, 'paas.blueprint_nextjs_app', {
      slug: 'nextjs-app',
      label: 'Next.js App',
      category: 'app',
      driver_compatibility: 'coolify',
      template_spec:
        '{"version":"3.15","services":{"web":{"image":"ghcr.io/moonwitness/nextjs-app:latest","ports":["3000:3000"],"environment":{"NODE_ENV":"production","PORT":"3000"},"resources":{"limits":{"cpus":"1.0","memory":"1G"}},"healthcheck":{"test":["CMD","wget","--spider","http://localhost:3000/health"],"interval":"30s","retries":3}}}}',
      capabilities: '["compose","private_network"]',
      default_port: 3000,
      healthcheck: '{"type":"http","path":"/health","port":3000}',
      parameter_schema: '[{"key":"app_database_url","is_secret":true}]',
      enabled: true,
      notes: 'Single-service Next.js application stack.',
    }),
    seed(PaasBlueprint, 'paas.blueprint_fastify_postgres', {
      slug: 'fastify-postgres',
      label: 'Fastify + Postgres',
      category: 'app',
      driver_compatibility: 'coolify',
      template_spec:
        '{"version":"3.15","services":{"api":{"image":"ghcr.io/moonwitness/fastify-api:latest","ports":["3000:3000"],"environment":{"DATABASE_URL":"postgres://app:{postgres_password}@postgres:5432/app"},"depends_on":["postgres"],"resources":{"limits":{"cpus":"1.0","memory":"1G"}},"healthcheck":{"test":["CMD","wget","--spider","http://localhost:3000/health"],"interval":"30s","retries":3}},"postgres":{"image":"postgres:16-alpine","environment":{"POSTGRES_USER":"app","POSTGRES_DB":"app","POSTGRES_PASSWORD":"{postgres_password}"},"volumes":["postgres-data:/var/lib/postgresql/data"],"resources":{"limits":{"cpus":"1.0","memory":"1G"}},"healthcheck":{"test":["CMD-SHELL","pg_isready -U app"],"interval":"30s","retries":3}}},"volumes":{"postgres-data":{}}}',
      capabilities: '["compose","private_network","persistent_volume"]',
      default_port: 3000,
      healthcheck: '{"type":"http","path":"/health","port":3000}',
      parameter_schema: '[{"key":"postgres_password","is_secret":true}]',
      enabled: true,
      notes: 'Fastify API stack with a managed Postgres database.',
    }),
    seed(ModelAccess, 'paas.access_superadmin_paas_connector', {
      group: ref('base.group_superadmin'),
      model_name: PaasConnector.modelName,
      read: true,
      create: true,
      write: true,
      unlink: true,
    }),
    seed(ModelAccess, 'paas.access_superadmin_paas_workload', {
      group: ref('base.group_superadmin'),
      model_name: PaasWorkload.modelName,
      read: true,
      create: true,
      write: true,
      unlink: true,
    }),
    seed(ModelAccess, 'paas.access_superadmin_paas_blueprint', {
      group: ref('base.group_superadmin'),
      model_name: PaasBlueprint.modelName,
      read: true,
      create: true,
      write: true,
      unlink: true,
    }),
    seed(ModelAccess, 'paas.access_superadmin_paas_provision_job', {
      group: ref('base.group_superadmin'),
      model_name: PaasProvisionJob.modelName,
      read: true,
      create: true,
      write: true,
      unlink: true,
    }),
    seed(ModelAccess, 'paas.access_superadmin_paas_action_log', {
      group: ref('base.group_superadmin'),
      model_name: PaasActionLog.modelName,
      read: true,
      create: true,
      write: true,
      unlink: true,
    }),
  ],
  views,
  menus: [
    {
      model: PaasConnector.modelName,
      label: 'PaaS Connectors',
      group: 'Infrastructure',
      sequence: 610,
    },
    {
      model: PaasWorkload.modelName,
      label: 'PaaS Services',
      group: 'Infrastructure',
      sequence: 620,
    },
    {
      model: PaasActionLog.modelName,
      label: 'PaaS Action Logs',
      group: 'Infrastructure',
      sequence: 630,
    },
    {
      model: PaasBlueprint.modelName,
      label: 'PaaS Blueprints',
      group: 'Infrastructure',
      sequence: 640,
    },
    {
      model: PaasProvisionJob.modelName,
      label: 'PaaS Provision Jobs',
      group: 'Infrastructure',
      sequence: 650,
    },
  ],
});
