import { defineModel, fields } from '@moonwitness/orm';
import { Company } from '@moonwitness/orm-base';

/**
 * Operator-configured PaaS control-plane connector (`paas.connector`).
 *
 * Follows ADR 0005 strictly: no column stores an actual credential. Either `secret_ref`
 * points to a host environment variable (`MW_PAAS_SECRET_*`) or `secret_vault_path` points to an
 * AES-256-GCM encrypted vault file unlocked with `MW_VAULT_KEY`.
 */
export const PaasConnector = defineModel('paas.connector', {
  table: 'paas_connectors',
  order: 'code asc',
  unique: [['code', 'company']],
  fields: {
    code: fields.string({
      required: true,
      pattern: '^[a-z][a-z0-9_-]{1,39}$',
      label: 'Code',
      help: 'Stable connector identifier used in routes, audit logs, and vault entries.',
    }),
    label: fields.string({ required: true, label: 'Label' }),
    company: fields.belongsTo(Company, {
      label: 'Company',
      help: 'Optional tenant owner. Leave empty for a platform-wide connector.',
    }),
    driver: fields.enum(['coolify', 'cloud_agent', 'dokploy', 'portainer', 'custom'], {
      required: true,
      default: 'coolify',
      label: 'Connector driver',
      help: 'Adapter implementation handling API discovery and lifecycle actions.',
    }),
    scheme: fields.enum(['https', 'http'], {
      required: true,
      default: 'https',
      label: 'Protocol',
    }),
    endpoint_host: fields.string({
      required: true,
      pattern: '^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$',
      label: 'Host or IP',
      help: 'Bare hostname or IPv4 address only (no scheme, port, userinfo, or path).',
    }),
    endpoint_port: fields.integer({ required: true, default: 443, label: 'Port' }),
    endpoint_path: fields.string({
      required: true,
      default: '/api/v1',
      label: 'API base path',
    }),
    retention: fields.enum(['loopback', 'private_network', 'external'], {
      required: true,
      default: 'loopback',
      label: 'Network scope',
      help: 'loopback stays on localhost; private_network and external require explicit egress policy.',
    }),
    secret_ref: fields.string({
      pattern: '^MW_PAAS_SECRET_[A-Z0-9_]{1,80}$',
      label: 'Secret env reference',
      help: 'Environment variable name only; credential material is never stored in Postgres.',
    }),
    secret_vault_path: fields.string({
      label: 'Encrypted vault path',
      help: 'Absolute path to the AES-256-GCM vault file when the credential was sealed via UI/API.',
    }),
    enabled: fields.boolean({ required: true, default: false, label: 'Enabled' }),
    connection_status: fields.enum(['untested', 'connected', 'degraded', 'error'], {
      required: true,
      default: 'untested',
      label: 'Connection status',
    }),
    driver_version: fields.string({ label: 'Detected version' }),
    last_connected_at: fields.string({ label: 'Last connected' }),
    last_sync_at: fields.string({ label: 'Last synced' }),
    last_error: fields.text({ label: 'Last error' }),
    notes: fields.text({ label: 'Notes' }),
  },
});

/**
 * Discovered service, application, database, project, or server managed through a connector.
 *
 * Coolify / the underlying PaaS remains the runtime source of truth; MoonWitness stores the
 * governance identity, tenant mapping, anti-self-lockout guard (`protected_self`), and last
 * observed summary.
 */
export const PaasWorkload = defineModel('paas.workload', {
  table: 'paas_workloads',
  order: 'name asc, id asc',
  unique: [['connector', 'external_kind', 'external_uuid']],
  fields: {
    connector: fields.belongsTo(PaasConnector, { required: true, label: 'Connector' }),
    company: fields.belongsTo(Company, {
      label: 'Company',
      help: 'Tenant permitted to operate this synced resource when non-superadmin access is granted.',
    }),
    external_uuid: fields.string({ required: true, label: 'External UUID' }),
    external_kind: fields.enum(['server', 'project', 'application', 'service', 'database'], {
      required: true,
      label: 'Resource kind',
    }),
    name: fields.string({ required: true, label: 'Service name' }),
    project_name: fields.string({ label: 'Project' }),
    environment_name: fields.string({ label: 'Environment' }),
    fqdn: fields.string({ label: 'Domain / URL' }),
    runtime_status: fields.string({ required: true, default: 'unknown', label: 'Status' }),
    protected_self: fields.boolean({
      required: true,
      default: false,
      label: 'Protected (self-lockout guard)',
      help: 'When enabled, destructive stop operations are rejected to prevent self-lockout.',
    }),
    capabilities_json: fields.text({
      required: true,
      default: '[]',
      label: 'Capabilities',
    }),
    metadata_json: fields.text({
      required: true,
      default: '{}',
      label: 'Metadata',
    }),
    last_synced_at: fields.string({ label: 'Last synced' }),
  },
});

/**
 * Blueprint definition in the PaaS catalog (`paas.blueprint`).
 *
 * Stores catalog metadata, driver compatibility, a compose/image template spec that uses
 * placeholder tokens for secrets (e.g. `{db_password}`), required capability flags, default
 * port and healthcheck metadata, and a parameter schema that lists keys and an `is_secret`
 * flag only - NEVER secret values.
 */
export const PaasBlueprint = defineModel('paas.blueprint', {
  table: 'paas_blueprints',
  order: 'slug asc',
  unique: [['slug', 'company']],
  fields: {
    slug: fields.string({
      required: true,
      pattern: '^[a-z][a-z0-9_-]{1,59}$',
      label: 'Slug',
      help: 'Stable blueprint identifier used in routes and provisioning.',
    }),
    label: fields.string({ required: true, label: 'Display name' }),
    category: fields.enum(['app', 'compose', 'database', 'messaging', 'storage'], {
      required: true,
      label: 'Category',
      help: 'Kind of workload this blueprint provisions.',
    }),
    company: fields.belongsTo(Company, {
      label: 'Company',
      help: 'Optional tenant owner. Leave empty for a platform-wide blueprint.',
    }),
    driver_compatibility: fields.enum(
      ['coolify', 'cloud_agent', 'dokploy', 'portainer', 'custom'],
      {
        required: true,
        default: 'coolify',
        label: 'Driver compatibility',
        help: 'Target PaaS driver able to provision this blueprint.',
      }
    ),
    template_spec: fields.text({
      required: true,
      default: '{}',
      label: 'Compose / template spec (JSON)',
      help: 'Docker Compose or custom template JSON. Use placeholders like {db_password} for secrets.',
    }),
    capabilities: fields.text({
      required: true,
      default: '[]',
      label: 'Required capabilities (JSON array)',
      help: 'Capability flags the target connector must provide, e.g. ["compose","private_network"].',
    }),
    default_port: fields.integer({
      label: 'Default port',
      help: 'Container port exposed by default when the stack is provisioned.',
    }),
    healthcheck: fields.text({
      required: true,
      default: '{}',
      label: 'Healthcheck metadata (JSON)',
      help: 'Healthcheck descriptor, e.g. {"type":"http","path":"/health","port":3000}.',
    }),
    parameter_schema: fields.text({
      required: true,
      default: '[]',
      label: 'Parameter schema (JSON array)',
      help: 'Array of {key, is_secret} entries only. Secret values are never stored here.',
    }),
    enabled: fields.boolean({ required: true, default: true, label: 'Enabled' }),
    notes: fields.text({ label: 'Notes' }),
  },
});

/**
 * Provision job tracking (`paas.provision_job`).
 *
 * Records an idempotent provisioning request with a status lifecycle, connector and
 * blueprint references, target project/environment, tenant/actor scoping, and a sanitized
 * error summary.
 */
export const PaasProvisionJob = defineModel('paas.provision_job', {
  table: 'paas_provision_jobs',
  order: 'id desc',
  fields: {
    connector: fields.belongsTo(PaasConnector, { required: true, label: 'Connector' }),
    blueprint: fields.belongsTo(PaasBlueprint, { required: true, label: 'Blueprint' }),
    company: fields.belongsTo(Company, {
      label: 'Company',
      help: 'Tenant that requested the provision.',
    }),
    target_project: fields.string({
      label: 'Target project',
      help: 'Upstream PaaS project receiving the provisioned stack.',
    }),
    target_environment: fields.string({
      label: 'Target environment',
      help: 'Upstream PaaS environment, e.g. production, staging, development.',
    }),
    requested_by: fields.string({ required: true, label: 'Requested by' }),
    status: fields.enum(['queued', 'running', 'succeeded', 'failed', 'rolled_back', 'cancelled'], {
      required: true,
      default: 'queued',
      label: 'Status',
      help: 'rolled_back marks a job whose partially created upstream resources were removed.',
    }),
    command_id: fields.string({
      required: true,
      unique: true,
      label: 'Command ID',
      help: 'Unique idempotency key for this provisioning request.',
    }),
    workload: fields.belongsTo(PaasWorkload, { label: 'Workload' }),
    error_summary: fields.text({ label: 'Error summary (sanitized)' }),
    started_at: fields.string({ label: 'Started at' }),
    completed_at: fields.string({ label: 'Completed at' }),
    notes: fields.text({ label: 'Notes' }),
  },
});

/**
 * Append-oriented audit record of PaaS connector checks, syncs, lifecycle actions, and env writes.
 */
export const PaasActionLog = defineModel('paas.action_log', {
  table: 'paas_action_logs',
  order: 'id desc',
  fields: {
    connector: fields.belongsTo(PaasConnector, { required: true, label: 'Connector' }),
    workload: fields.belongsTo(PaasWorkload, { label: 'Workload' }),
    company: fields.belongsTo(Company, { label: 'Company' }),
    command_id: fields.string({ required: true, unique: true, label: 'Command ID' }),
    actor_login: fields.string({ required: true, label: 'Actor' }),
    action: fields.enum(
      [
        'test_connection',
        'sync',
        'deploy',
        'start',
        'stop',
        'restart',
        'env_upsert',
        'read_logs',
        'provision',
        'rollback',
        'backup',
      ],
      { required: true, label: 'Action' }
    ),
    outcome: fields.enum(['queued', 'succeeded', 'failed', 'rejected'], {
      required: true,
      label: 'Outcome',
    }),
    external_ref: fields.string({ label: 'External reference' }),
    summary: fields.text({ label: 'Summary' }),
    executed_at: fields.string({ label: 'Executed at' }),
  },
});
