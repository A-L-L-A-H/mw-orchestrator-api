import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import {
  assertAllowedPaasEndpoint,
  parseConnectorEndpoint,
  resolveConnectorSecretRef,
  type PaasEgressPolicy,
  type PaasRetentionScope,
  type PaasScheme,
} from '@moonwitness/orm-paas';
import { readProviderKey, writeProviderVault } from '../ai/provider-vault.js';
import type { DiscoveredWorkload } from './driver.js';
import { redactSensitiveText } from './coolify-driver.js';

export interface StoredConnectorRow {
  readonly id: number;
  readonly code: string;
  readonly label: string;
  readonly company_id: number | null;
  readonly driver: string;
  readonly scheme: PaasScheme;
  readonly endpoint_host: string;
  readonly endpoint_port: number;
  readonly endpoint_path: string;
  readonly retention: PaasRetentionScope;
  readonly secret_ref: string | null;
  readonly secret_vault_path: string | null;
  readonly enabled: boolean | number;
  readonly connection_status: string;
  readonly driver_version: string | null;
  readonly last_connected_at: string | null;
  readonly last_sync_at: string | null;
  readonly last_error: string | null;
  readonly notes: string | null;
}

export interface StoredWorkloadRow {
  readonly id: number;
  readonly connector_id: number;
  readonly company_id: number | null;
  readonly external_uuid: string;
  readonly external_kind: string;
  readonly name: string;
  readonly project_name: string | null;
  readonly environment_name: string | null;
  readonly fqdn: string | null;
  readonly runtime_status: string;
  readonly protected_self: boolean | number;
  readonly capabilities_json: string;
  readonly metadata_json: string;
  readonly last_synced_at: string | null;
}

export function vaultKeyForConnector(code: string): string {
  return `paas_${code.replaceAll('-', '_')}`;
}

export function presentConnector(row: StoredConnectorRow): Record<string, unknown> {
  const endpointRow = {
    code: String(row.code),
    scheme: row.scheme,
    retention: row.retention,
    endpoint_host: String(row.endpoint_host),
    endpoint_port: Number(row.endpoint_port),
    endpoint_path: String(row.endpoint_path),
    secret_ref: row.secret_ref,
    secret_vault_path: row.secret_vault_path,
    enabled: row.enabled === true || row.enabled === 1,
  };
  let endpoint: string | null = null;
  let configurationError: string | null = null;
  try {
    endpoint = parseConnectorEndpoint(endpointRow).baseUrl;
  } catch (error) {
    configurationError = error instanceof Error ? error.message : 'invalid endpoint';
  }
  return {
    id: Number(row.id),
    code: endpointRow.code,
    label: String(row.label),
    company_id: row.company_id === null ? null : Number(row.company_id),
    driver: String(row.driver),
    scheme: endpointRow.scheme,
    endpoint_host: endpointRow.endpoint_host,
    endpoint_port: endpointRow.endpoint_port,
    endpoint_path: endpointRow.endpoint_path,
    endpoint,
    retention: endpointRow.retention,
    secret_ref: row.secret_ref,
    has_vault_secret: Boolean(row.secret_vault_path),
    enabled: endpointRow.enabled,
    connection_status: String(row.connection_status),
    driver_version: row.driver_version,
    last_connected_at: row.last_connected_at,
    last_sync_at: row.last_sync_at,
    last_error: row.last_error,
    notes: row.notes,
    configuration_error: configurationError,
  };
}

export function presentWorkload(
  row: StoredWorkloadRow,
  connector?: Pick<StoredConnectorRow, 'code' | 'label' | 'driver'> | null
): Record<string, unknown> {
  let capabilities: unknown;
  let metadata: unknown;
  try {
    capabilities = JSON.parse(row.capabilities_json || '[]');
  } catch {
    capabilities = [];
  }
  try {
    metadata = JSON.parse(row.metadata_json || '{}');
  } catch {
    metadata = {};
  }
  return {
    id: Number(row.id),
    connector_id: Number(row.connector_id),
    connector_code: connector?.code ?? null,
    connector_label: connector?.label ?? null,
    connector_driver: connector?.driver ?? null,
    company_id: row.company_id === null ? null : Number(row.company_id),
    external_uuid: row.external_uuid,
    external_kind: row.external_kind,
    name: row.name,
    project_name: row.project_name,
    environment_name: row.environment_name,
    fqdn: row.fqdn,
    runtime_status: row.runtime_status,
    protected_self: row.protected_self === true || row.protected_self === 1,
    capabilities,
    metadata,
    last_synced_at: row.last_synced_at,
  };
}

export async function sealConnectorCredential(
  vaultPath: string,
  code: string,
  credential: string,
  env: Readonly<Record<string, string | undefined>>
): Promise<string> {
  await writeProviderVault(vaultPath, vaultKeyForConnector(code), credential, env.MW_VAULT_KEY);
  return vaultPath;
}

export async function resolveConnectorCredential(
  row: StoredConnectorRow,
  env: Readonly<Record<string, string | undefined>>
): Promise<string> {
  if (row.secret_vault_path) {
    const sealed = await readProviderKey(
      row.secret_vault_path,
      vaultKeyForConnector(row.code),
      env.MW_VAULT_KEY
    );
    if (sealed && sealed.trim().length > 0) return sealed.trim();
  }
  const fromRef = resolveConnectorSecretRef(row.secret_ref, env);
  if (fromRef) return fromRef;
  throw new Error(
    `Connector '${row.code}' has no resolved credential (configure encrypted vault credential or ${row.secret_ref ?? 'MW_PAAS_SECRET_*'})`
  );
}

export function validateConnectorEgress(row: StoredConnectorRow, policy: PaasEgressPolicy): string {
  const endpoint = assertAllowedPaasEndpoint(
    {
      code: row.code,
      scheme: row.scheme,
      retention: row.retention,
      endpoint_host: row.endpoint_host,
      endpoint_port: Number(row.endpoint_port),
      endpoint_path: row.endpoint_path,
    },
    policy
  );
  return endpoint.baseUrl;
}

export async function recordPaasActionLog(
  db: Knex,
  entry: {
    readonly connectorId: number;
    readonly workloadId?: number | null;
    readonly companyId?: number | null;
    readonly actorLogin: string;
    readonly action:
      | 'test_connection'
      | 'sync'
      | 'deploy'
      | 'start'
      | 'stop'
      | 'restart'
      | 'env_upsert'
      | 'read_logs'
      | 'provision'
      | 'rollback'
      | 'backup';
    readonly outcome: 'queued' | 'succeeded' | 'failed' | 'rejected';
    readonly externalRef?: string | null;
    readonly summary: string;
  }
): Promise<void> {
  await db('paas_action_logs').insert({
    connector_id: entry.connectorId,
    workload_id: entry.workloadId ?? null,
    company_id: entry.companyId ?? null,
    command_id: `paas_${randomUUID()}`,
    actor_login: entry.actorLogin,
    action: entry.action,
    outcome: entry.outcome,
    external_ref: entry.externalRef ?? null,
    summary: redactSensitiveText(entry.summary),
    executed_at: new Date().toISOString(),
  });
}

export async function syncDiscoveredWorkloads(
  db: Knex,
  connectorId: number,
  items: readonly DiscoveredWorkload[]
): Promise<{ readonly inserted: number; readonly updated: number }> {
  const now = new Date().toISOString();
  let inserted = 0;
  let updated = 0;

  await db.transaction(async (trx) => {
    for (const item of items) {
      const existing = await trx('paas_workloads')
        .where({
          connector_id: connectorId,
          external_kind: item.externalKind,
          external_uuid: item.externalUuid,
        })
        .first<{ id: number }>();

      const payload = {
        name: item.name,
        project_name: item.projectName,
        environment_name: item.environmentName,
        fqdn: item.fqdn,
        runtime_status: item.runtimeStatus,
        capabilities_json: JSON.stringify(item.capabilities),
        metadata_json: JSON.stringify(item.metadata),
        last_synced_at: now,
      };

      if (existing) {
        // Deliberately preserve `company_id` and `protected_self` governance fields on re-sync.
        await trx('paas_workloads').where({ id: existing.id }).update(payload);
        updated += 1;
      } else {
        await trx('paas_workloads').insert({
          connector_id: connectorId,
          external_uuid: item.externalUuid,
          external_kind: item.externalKind,
          protected_self: false,
          ...payload,
        });
        inserted += 1;
      }
    }
  });

  return { inserted, updated };
}
