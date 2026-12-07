import path from 'node:path';
import type { PaasEgressMode, PaasEgressPolicy } from '@moonwitness/orm-paas';

export interface PaasEnvConfig extends PaasEgressPolicy {
  readonly timeoutMs: number;
  readonly vaultPath: string;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 120_000;

function parseBoolean(raw: string | undefined, fallback: boolean, name: string): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  if (raw.trim() === 'true') return true;
  if (raw.trim() === 'false') return false;
  throw new Error(`${name} must be true or false`);
}

function parseAllowedHosts(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw.trim() === '') return [];
  const entries = raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
  for (const host of entries) {
    if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u.test(host)) {
      throw new Error(
        `PAAS_ALLOWED_HOSTS contains '${host}'; entries must be bare lowercase hostnames or IPv4 addresses`
      );
    }
  }
  return [...new Set(entries)].sort();
}

function parseTimeoutMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < MIN_TIMEOUT_MS || value > MAX_TIMEOUT_MS) {
    throw new Error(
      `PAAS_TIMEOUT_MS must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`
    );
  }
  return value;
}

/**
 * Reads runtime PaaS connector egress and vault configuration from environment variables.
 *
 * Defaults fail closed to loopback-only (`PAAS_EGRESS=loopback`) until an operator explicitly
 * permits remote or private-network hosts.
 */
export function readPaasConfig(
  environment: Readonly<Record<string, string | undefined>> = process.env
): PaasEnvConfig {
  const egressRaw = (environment.PAAS_EGRESS ?? 'loopback').trim().toLowerCase();
  if (egressRaw !== 'loopback' && egressRaw !== 'allowlist') {
    throw new Error('PAAS_EGRESS must be loopback or allowlist');
  }
  const egress: PaasEgressMode = egressRaw;
  const allowPrivateNetwork = parseBoolean(
    environment.PAAS_ALLOW_PRIVATE_NETWORK,
    false,
    'PAAS_ALLOW_PRIVATE_NETWORK'
  );
  const allowedHosts = parseAllowedHosts(environment.PAAS_ALLOWED_HOSTS);
  const rawVaultPath = environment.PAAS_VAULT_PATH?.trim();
  const vaultPath =
    rawVaultPath && rawVaultPath.length > 0
      ? path.resolve(rawVaultPath)
      : path.resolve(
          environment.ATTACHMENT_STORAGE_DIR || '/var/lib/moonwitness/attachments',
          '../paas-vault.enc.json'
        );

  return {
    egress,
    allowedHosts,
    allowPrivateNetwork,
    timeoutMs: parseTimeoutMs(environment.PAAS_TIMEOUT_MS),
    vaultPath,
  };
}
