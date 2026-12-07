import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import { MagpieBackupError, openMagpieBackup } from '@moonwitness/ai-routing';
import { planMagpieImport } from '../ai/magpie-import.js';
import { writeProviderVault } from '../ai/provider-vault.js';
import { noStore } from '../http/headers.js';

/**
 * Imports a sealed Magpie backup into the provider catalog.
 *
 * Superadmin only: the catalog decides where every prompt in the deployment may go, so it is not
 * a per-company setting. The passphrase arrives in the request body and is never written to a
 * log, a response, or a database row; the keys it unlocks go to an encrypted vault file.
 *
 * Every imported row is staged disabled. An import is a review, not a redirection.
 */
const MANAGE_ROLE = 'superadmin';
const MAX_BACKUP_BYTES = 20 * 1024 * 1024;
const MAX_PASSPHRASE_LENGTH = 512;

const COLUMNS = [
  'code',
  'label',
  'retention',
  'endpoint_host',
  'endpoint_port',
  'endpoint_path',
  'dialect',
  'model',
  'priority',
  'cost_per_request',
  'secret_ref',
  'enabled',
  'review_notes',
  'secret_vault_path',
] as const;

export interface MagpieImportRoutesOptions {
  /** Absolute path of the encrypted vault file that receives provider keys. */
  readonly vaultPath: string;
}

function requireSuperadmin(request: FastifyRequest, reply: FastifyReply): boolean {
  if (!request.auth) {
    reply.code(401).send({ success: false, error: 'Authentication required' });
    return false;
  }
  if (request.auth.role !== MANAGE_ROLE) {
    reply.code(403).send({ success: false, error: 'Magpie import requires superadmin' });
    return false;
  }
  return true;
}

export const magpieImportRoutes: FastifyPluginAsync<MagpieImportRoutesOptions> = async (
  fastify,
  options
) => {
  await fastify.register(multipart, {
    limits: { fileSize: MAX_BACKUP_BYTES, files: 1, fields: 4, fieldSize: MAX_PASSPHRASE_LENGTH },
  });

  fastify.post('/api/ai/magpie/import', async (request, reply) => {
    noStore(reply);
    if (!requireSuperadmin(request, reply)) return reply;

    let backupRaw: string | undefined;
    let passphrase: string | undefined;

    try {
      const parts = request.parts();
      for await (const part of parts) {
        if (part.type === 'file') {
          if (part.fieldname !== 'backup') continue;
          const chunks: Buffer[] = [];
          for await (const chunk of part.file) chunks.push(chunk as Buffer);
          backupRaw = Buffer.concat(chunks).toString('utf8');
        } else if (part.fieldname === 'passphrase') {
          passphrase = String(part.value);
        }
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return reply
        .code(400)
        .send({ success: false, error: `The backup could not be read: ${detail}` });
    }

    if (backupRaw === undefined || backupRaw.length === 0) {
      return reply.code(400).send({ success: false, error: 'A backup file is required' });
    }
    if (passphrase === undefined || passphrase.length === 0) {
      return reply.code(400).send({ success: false, error: 'The passphrase is required' });
    }

    let bundle;
    try {
      bundle = openMagpieBackup(backupRaw, passphrase);
    } catch (error) {
      if (error instanceof MagpieBackupError) {
        return reply.code(400).send({ success: false, error: error.message });
      }
      throw error instanceof Error ? error : new Error(String(error));
    }

    const plan = planMagpieImport(bundle);
    const table = fastify.db('ai_providers');
    const existing = new Set((await table.select('code')).map((row: { code: string }) => row.code));
    const inserted: string[] = [];
    const skippedExisting: string[] = [];

    for (const row of plan.rows) {
      if (existing.has(row.code)) {
        skippedExisting.push(row.code);
        continue;
      }
      await table.insert(Object.fromEntries(COLUMNS.map((column) => [column, row[column]])));
      const key = plan.keys[row.code];
      if (key !== undefined) {
        await writeProviderVault(options.vaultPath, row.code, key, process.env.MW_VAULT_KEY);
      }
      inserted.push(row.code);
    }

    if (inserted.length > 0) await fastify.ai.refresh();

    return reply.send({
      success: true,
      data: {
        inserted,
        already_present: skippedExisting,
        warnings: plan.warnings,
        skipped: plan.skipped,
        groups: plan.groups,
      },
    });
  });
};
