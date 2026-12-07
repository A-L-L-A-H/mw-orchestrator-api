import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import type { AttachmentStorage } from '@moonwitness/orm-storage';
import { PaasDriverError, type PaasDriverContext } from './driver.js';
import { recordPaasActionLog, resolveConnectorCredential } from './service.js';
import { redactSensitiveText } from './coolify-driver.js';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const MAX_BACKUP_BYTES = 2 * 1024 * 1024 * 1024;

export interface PaasBackupResult {
  readonly objectKey: string;
  readonly checksum: string;
  readonly sizeBytes: number;
  readonly createdAt: string;
}

function sha256(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function parseKey(value: string): Buffer {
  const key = Buffer.from(value, 'base64');
  if (key.byteLength !== 32) {
    throw new PaasDriverError('PAAS_BACKUP_KEY must decode to 32 bytes', 400, 'BACKUP_KEY_INVALID');
  }
  return key;
}

/** Encrypt a database dump before it leaves the MoonWitness process. */
export function encryptPaasBackup(plain: Uint8Array, key: Buffer): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  return Buffer.concat([
    Buffer.from('MWBAK01'),
    iv,
    cipher.update(plain),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

/** Decrypt a backup produced by `encryptPaasBackup`. */
export function decryptPaasBackup(encrypted: Uint8Array, key: Buffer): Buffer {
  if (encrypted.byteLength < 7 + IV_BYTES + 16) {
    throw new PaasDriverError('Encrypted backup is truncated', 400, 'BACKUP_INVALID');
  }
  const magic = Buffer.from(encrypted.slice(0, 7)).toString('ascii');
  if (magic !== 'MWBAK01') {
    throw new PaasDriverError('Encrypted backup has an unknown header', 400, 'BACKUP_INVALID');
  }
  const iv = Buffer.from(encrypted.slice(7, 7 + IV_BYTES));
  const authTag = Buffer.from(encrypted.slice(encrypted.byteLength - 16));
  const body = Buffer.from(encrypted.slice(7 + IV_BYTES, encrypted.byteLength - 16));
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

export interface PaasBackupS3Options {
  readonly db: Knex;
  readonly storage: AttachmentStorage;
  readonly connectorId: number;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly dump: (ctx: PaasDriverContext) => Promise<Uint8Array>;
  readonly context: PaasDriverContext;
  readonly maxBackupBytes?: number;
}

/**
 * Creates an encrypted PaaS backup, stores it through the shared storage adapter, and records
 * only non-secret checksum metadata in `paas.action_log`.
 */
export async function backupPaaSDatabaseToS3(
  options: PaasBackupS3Options
): Promise<PaasBackupResult> {
  const keyValue = options.environment.PAAS_BACKUP_KEY;
  if (!keyValue) {
    throw new PaasDriverError('PAAS_BACKUP_KEY is required', 503, 'BACKUP_KEY_MISSING');
  }
  const key = parseKey(keyValue);
  const actorLogin = options.environment.PAAS_BACKUP_ACTOR ?? 'system';
  try {
    const plaintext = await options.dump(options.context);
    const maxBytes = options.maxBackupBytes ?? MAX_BACKUP_BYTES;
    if (plaintext.byteLength === 0 || plaintext.byteLength > maxBytes) {
      throw new PaasDriverError(
        'Backup dump size is outside the allowed range',
        400,
        'BACKUP_SIZE_INVALID'
      );
    }
    const encrypted = encryptPaasBackup(plaintext, key);
    const objectKey = randomUUID();
    const stored = await options.storage.put(objectKey, encrypted);
    const checksum = stored.checksum ?? sha256(encrypted);
    const createdAt = new Date().toISOString();
    await recordPaasActionLog(options.db, {
      connectorId: options.connectorId,
      actorLogin,
      action: 'backup',
      outcome: 'succeeded',
      externalRef: objectKey,
      summary: `Encrypted backup stored (${stored.sizeBytes} bytes, sha256 ${checksum})`,
    });
    return { objectKey, checksum, sizeBytes: stored.sizeBytes, createdAt };
  } catch (error) {
    const safeError = redactSensitiveText(
      error instanceof Error ? error.message : 'PaaS backup failed'
    ).slice(0, 1_000);
    try {
      await recordPaasActionLog(options.db, {
        connectorId: options.connectorId,
        actorLogin,
        action: 'backup',
        outcome: 'failed',
        externalRef: null,
        summary: safeError,
      });
    } catch {
      // audit failure must not mask original error
    }
    throw error;
  }
}

/** Resolves the connector credential only for dump transports that need it. */
export async function backupCredential(
  row: Parameters<typeof resolveConnectorCredential>[0],
  environment: Readonly<Record<string, string | undefined>>
): Promise<string> {
  return resolveConnectorCredential(row, environment);
}
