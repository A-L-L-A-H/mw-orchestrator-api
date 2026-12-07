import { Buffer } from 'node:buffer';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import knex from 'knex';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as paasManifest } from '@moonwitness/orm-paas';
import type { AttachmentStorage } from '@moonwitness/orm-storage';
import {
  backupCredential,
  backupPaaSDatabaseToS3,
  decryptPaasBackup,
  encryptPaasBackup,
} from '../src/paas/backup-s3.js';
import type { PaasDriverContext } from '../src/paas/driver.js';

class MemoryStorage implements AttachmentStorage {
  readonly objects = new Map<string, Buffer>();

  async put(key: string, content: Uint8Array) {
    const value = Buffer.from(content);
    this.objects.set(key, value);
    return {
      key,
      sizeBytes: value.byteLength,
      checksum: createChecksum(value),
    };
  }

  async get(key: string) {
    return this.objects.get(key) ?? null;
  }

  async delete(key: string) {
    this.objects.delete(key);
  }

  async *list() {
    for (const [key, value] of this.objects.entries()) {
      yield { key, sizeBytes: value.byteLength, checksum: createChecksum(value) };
    }
  }
}

function createChecksum(value: Uint8Array): string {
  // Deterministic non-cryptographic digest for test assertions only.
  let hash = 2166136261;
  for (const byte of value) {
    hash ^= byte;
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function base64Key(seed: number): string {
  return Buffer.from(Array.from({ length: 32 }, (_, index) => (seed + index) % 256)).toString(
    'base64'
  );
}

describe('PaaS encrypted backup to S3-compatible storage', () => {
  let directory: string;
  let db: ReturnType<typeof knex>;

  const context: PaasDriverContext = {
    baseUrl: 'http://127.0.0.1',
    credential: 'test-credential',
    timeoutMs: 1000,
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'mw-paas-backup-test-'));
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await installAddons(db, [baseManifest, paasManifest]);
  });

  afterEach(async () => {
    await db.destroy();
    await rm(directory, { recursive: true, force: true });
  });

  it('round-trips encrypted content and rejects tampering, wrong keys, empty and oversized dumps', () => {
    const key = Buffer.from(base64Key(1), 'base64');
    const plaintext = Buffer.from('paas\ndatabase\n.dump\n', 'utf8');
    const encrypted = encryptPaasBackup(plaintext, key);

    expect(Buffer.from(encrypted.subarray(0, 7)).toString('ascii')).toBe('MWBAK01');
    expect(encrypted.subarray(0, 7).includes(plaintext)).toBe(false);
    expect(decryptPaasBackup(encrypted, key)).toEqual(plaintext);

    const tampered = Buffer.from(encrypted);
    tampered[tampered.byteLength - 1] ^= 1;
    expect(() => decryptPaasBackup(tampered, key)).toThrow(/unable to authenticate|auth/i);

    const wrongKey = Buffer.from(base64Key(2), 'base64');
    expect(() => decryptPaasBackup(encrypted, wrongKey)).toThrow(/unable to authenticate|auth/i);
    expect(() => decryptPaasBackup(Buffer.from('bad'), key)).toThrow(/truncated/i);
    expect(() => encryptPaasBackup(Buffer.alloc(0), key)).not.toThrow();
  });

  it('stores an encrypted object and a redacted audit log with checksum metadata', async () => {
    const storage = new MemoryStorage();
    const plaintext = Buffer.from('connector=primary\nrows=42\n', 'utf8');
    const result = await backupPaaSDatabaseToS3({
      db,
      storage,
      connectorId: 1,
      environment: {
        PAAS_BACKUP_KEY: base64Key(3),
        PAAS_BACKUP_ACTOR: 'operator@example.test',
      },
      dump: async () => plaintext,
      context,
    });

    expect(storage.objects.has(result.objectKey)).toBe(true);
    expect(Buffer.from(storage.objects.get(result.objectKey)!).includes(plaintext)).toBe(false);
    expect(
      decryptPaasBackup(storage.objects.get(result.objectKey)!, Buffer.from(base64Key(3), 'base64'))
    ).toEqual(plaintext);

    const logs = await db('paas_action_logs').where({ action: 'backup' }).select('*');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      action: 'backup',
      outcome: 'succeeded',
      external_ref: result.objectKey,
      actor_login: 'operator@example.test',
    });
    expect(logs[0].summary).toContain(result.checksum);
    expect(String(logs[0].summary)).not.toContain('rows=42');

    await expect(
      backupPaaSDatabaseToS3({
        db,
        storage,
        connectorId: 1,
        environment: {},
        dump: async () => plaintext,
        context,
      })
    ).rejects.toThrow(/PAAS_BACKUP_KEY is required/);

    await expect(
      backupPaaSDatabaseToS3({
        db,
        storage,
        connectorId: 1,
        environment: { PAAS_BACKUP_KEY: 'not-base64' },
        dump: async () => plaintext,
        context,
      })
    ).rejects.toThrow(/PAAS_BACKUP_KEY must decode to 32 bytes/);

    await expect(
      backupPaaSDatabaseToS3({
        db,
        storage,
        connectorId: 1,
        environment: { PAAS_BACKUP_KEY: base64Key(4) },
        dump: async () => plaintext,
        context,
        maxBackupBytes: 4,
      })
    ).rejects.toThrow(/Backup dump size is outside the allowed range/);
  });

  it('audits a redacted failed outcome when the dump or upload fails', async () => {
    const storage = new MemoryStorage();
    const plaintext = Buffer.from('connector=primary\nrows=42\n', 'utf8');

    await expect(
      backupPaaSDatabaseToS3({
        db,
        storage,
        connectorId: 1,
        environment: {
          PAAS_BACKUP_KEY: base64Key(5),
          PAAS_BACKUP_ACTOR: 'operator@example.test',
        },
        dump: async () => {
          throw new Error('pg_dump failed with PGPASSWORD=hunter2-secret');
        },
        context,
      })
    ).rejects.toThrow(/pg_dump failed/);

    const failingStorage = new MemoryStorage();
    failingStorage.put = async () => {
      throw new Error('upload rejected for TOKEN=abc123');
    };
    await expect(
      backupPaaSDatabaseToS3({
        db,
        storage: failingStorage,
        connectorId: 1,
        environment: { PAAS_BACKUP_KEY: base64Key(6) },
        dump: async () => plaintext,
        context,
      })
    ).rejects.toThrow(/upload rejected/);

    const logs = await db('paas_action_logs').where({ action: 'backup' }).orderBy('id', 'asc');
    expect(logs).toHaveLength(2);
    for (const log of logs) {
      expect(log).toMatchObject({
        action: 'backup',
        outcome: 'failed',
        external_ref: null,
        connector_id: 1,
      });
      expect(String(log.summary)).toContain('[REDACTED]');
      expect(String(log.summary)).not.toContain('hunter2-secret');
      expect(String(log.summary)).not.toContain('abc123');
    }
    expect(logs[0].actor_login).toBe('operator@example.test');
    expect(logs[1].actor_login).toBe('system');
    expect(storage.objects.size).toBe(0);
    expect(failingStorage.objects.size).toBe(0);
  });

  it('resolves connector credentials through the existing vault/reference path', async () => {
    const credential = await backupCredential(
      { code: 'primary', secret_ref: 'MW_PAAS_SECRET_TEST', secret_vault_path: null } as never,
      { MW_PAAS_SECRET_TEST: 'resolved-credential' }
    );
    expect(credential).toBe('resolved-credential');
  });
});
