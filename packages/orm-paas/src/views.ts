import { defineView } from '@moonwitness/orm';
import {
  PaasActionLog,
  PaasBlueprint,
  PaasConnector,
  PaasProvisionJob,
  PaasWorkload,
} from './models.js';

export const views = [
  defineView(PaasConnector, {
    title: 'PaaS Connectors',
    list: {
      columns: [
        'code',
        'label',
        'driver',
        'scheme',
        'endpoint_host',
        'endpoint_port',
        'connection_status',
        'enabled',
      ],
      order: 'code asc',
    },
    form: {
      sections: [
        { title: 'Identity', fields: ['code', 'label', 'company', 'driver', 'enabled'] },
        {
          title: 'Endpoint',
          fields: ['scheme', 'endpoint_host', 'endpoint_port', 'endpoint_path', 'retention'],
        },
        { title: 'Credentials', fields: ['secret_ref', 'secret_vault_path'] },
        {
          title: 'Telemetry',
          fields: [
            'connection_status',
            'driver_version',
            'last_connected_at',
            'last_sync_at',
            'last_error',
            'notes',
          ],
        },
      ],
    },
    search: {
      fields: ['code', 'label', 'endpoint_host'],
      filters: [
        { label: 'Enabled', domain: [['enabled', '=', true]] },
        { label: 'Coolify', domain: [['driver', '=', 'coolify']] },
      ],
    },
  }),
  defineView(PaasWorkload, {
    title: 'PaaS Services',
    list: {
      columns: [
        'name',
        'external_kind',
        'connector',
        'company',
        'runtime_status',
        'fqdn',
        'protected_self',
      ],
      order: 'name asc, id asc',
    },
    form: {
      sections: [
        {
          title: 'Resource',
          fields: ['connector', 'company', 'external_kind', 'external_uuid', 'name'],
        },
        {
          title: 'Deployment',
          fields: ['project_name', 'environment_name', 'fqdn', 'runtime_status', 'protected_self'],
        },
        { title: 'Metadata', fields: ['capabilities_json', 'metadata_json', 'last_synced_at'] },
      ],
    },
    search: {
      fields: ['name', 'external_uuid', 'fqdn', 'project_name'],
      filters: [
        { label: 'Protected', domain: [['protected_self', '=', true]] },
        { label: 'Applications', domain: [['external_kind', '=', 'application']] },
      ],
    },
  }),
  defineView(PaasBlueprint, {
    title: 'PaaS Blueprints',
    list: {
      columns: [
        'slug',
        'label',
        'category',
        'driver_compatibility',
        'default_port',
        'company',
        'enabled',
      ],
      order: 'slug asc',
    },
    form: {
      sections: [
        {
          title: 'Catalog',
          fields: ['slug', 'label', 'category', 'company', 'driver_compatibility', 'enabled'],
        },
        {
          title: 'Specification',
          fields: [
            'template_spec',
            'capabilities',
            'default_port',
            'healthcheck',
            'parameter_schema',
          ],
        },
        { title: 'Notes', fields: ['notes'] },
      ],
    },
    search: {
      fields: ['slug', 'label'],
      filters: [
        { label: 'Apps', domain: [['category', '=', 'app']] },
        { label: 'Enabled', domain: [['enabled', '=', true]] },
      ],
    },
  }),
  defineView(PaasProvisionJob, {
    title: 'PaaS Provision Jobs',
    list: {
      columns: [
        'command_id',
        'status',
        'blueprint',
        'connector',
        'target_project',
        'target_environment',
        'company',
        'requested_by',
        'workload',
      ],
      order: 'id desc',
    },
    form: {
      sections: [
        {
          title: 'Request',
          fields: ['command_id', 'status', 'requested_by', 'company'],
        },
        {
          title: 'Target',
          fields: ['connector', 'blueprint', 'target_project', 'target_environment', 'workload'],
        },
        {
          title: 'Execution',
          fields: ['started_at', 'completed_at', 'error_summary', 'notes'],
        },
      ],
    },
    search: {
      fields: ['command_id', 'requested_by', 'target_project', 'target_environment'],
      filters: [
        { label: 'Queued', domain: [['status', '=', 'queued']] },
        { label: 'Failed', domain: [['status', '=', 'failed']] },
      ],
    },
  }),
  defineView(PaasActionLog, {
    title: 'PaaS Action Logs',
    list: {
      columns: [
        'executed_at',
        'actor_login',
        'action',
        'outcome',
        'connector',
        'workload',
        'external_ref',
      ],
      order: 'id desc',
    },
    form: {
      sections: [
        {
          title: 'Execution',
          fields: ['command_id', 'executed_at', 'actor_login', 'action', 'outcome'],
        },
        {
          title: 'Target',
          fields: ['connector', 'workload', 'company', 'external_ref', 'summary'],
        },
      ],
    },
    search: {
      fields: ['command_id', 'actor_login', 'external_ref', 'summary'],
      filters: [{ label: 'Failed or Rejected', domain: [['outcome', '=', 'rejected']] }],
    },
  }),
];
