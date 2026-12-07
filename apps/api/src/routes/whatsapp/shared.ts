/**
 * Helpers shared by more than one WhatsApp route module.
 *
 * These were plugin-private in the single-file router. They are exported here because moving
 * them would have forced every call site to change; the module stays internal to the route
 * package and is not re-exported publicly.
 */
import type { FastifyRequest } from 'fastify';
import type { AttachmentStorage } from '@moonwitness/orm-storage';
import type { Knex } from 'knex';
import { createHash, randomUUID } from 'node:crypto';
import { PassThrough, Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isRecord, MAX_ATTACHMENT_BYTES } from '@moonwitness/types';
import {} from '../../whatsapp/models.js';
import { mimeMatchesSignature, safeMime, sniffMime } from '../../whatsapp/media.js';
import { gowaRequest } from '../../whatsapp/gowa-client.js';
import {} from '@moonwitness/jobs';
import {} from '../../whatsapp/outbox-consumer.js';
import {} from '@moonwitness/orm-notification';
import {
  MalwareScannerUnavailableError,
  type AttachmentScanner,
} from '../../whatsapp/clamav-scanner.js';
import type {} from '../../whatsapp/media-thumbnail.js';
import {} from '../../observability/metrics.js';
import type { GoWADeviceStatus, OutgoingUpload } from './types.js';
import {
  DEVICE_STATUS_JID_RETRY_COOLDOWN_MS,
  MediaScanInfectedError,
  MediaStorageError,
  MediaStorageObjectMissingError,
  MediaTooLargeError,
  deviceStatusJidRetryAfter,
} from './state.js';
import { AMBIGUOUS_SEND_MATCH_WINDOW_MS, safeFileName } from './helpers.js';
export async function parseOutgoingUpload(
  req: FastifyRequest,
  storage: AttachmentStorage,
  scanner: AttachmentScanner | null,
  extraFields: string[] = []
): Promise<OutgoingUpload> {
  const fields: Record<string, string> = {};
  if (req.isMultipart() === false && req.headers['content-type']?.includes('application/json')) {
    const body = isRecord(req.body) ? req.body : null;
    if (
      !body ||
      Object.keys(body).some(
        (key) =>
          !['content', 'reply_to_message_id', 'upload_ticket_id', ...extraFields].includes(key)
      ) ||
      typeof body.content !== 'string' ||
      body.content.length > 8000 ||
      (body.reply_to_message_id !== undefined &&
        (!Number.isSafeInteger(body.reply_to_message_id) ||
          Number(body.reply_to_message_id) < 1)) ||
      (body.upload_ticket_id !== undefined &&
        (!Number.isSafeInteger(body.upload_ticket_id) || Number(body.upload_ticket_id) < 1))
    )
      throw Object.assign(new Error('Invalid message payload'), { statusCode: 400 });
    if (body.content) fields.content = body.content;
    if (body.reply_to_message_id !== undefined)
      fields.reply_to_message_id = String(body.reply_to_message_id);
    if (body.upload_ticket_id !== undefined)
      fields.upload_ticket_id = String(body.upload_ticket_id);
    for (const field of extraFields) {
      const value = body[field];
      if (value !== undefined) {
        if (typeof value !== 'boolean' && typeof value !== 'string')
          throw Object.assign(new Error('Invalid message payload'), { statusCode: 400 });
        fields[field] = String(value);
      }
    }
    return {
      fields,
      mediaKey: null,
      mediaMime: 'application/octet-stream',
      mediaFileName: null,
      mediaDigest: '',
      mediaSizeBytes: null,
    };
  }
  let mediaKey: string | null = null;
  let mediaMime = 'application/octet-stream';
  let mediaFileName: string | null = null;
  let mediaDigest = '';
  let mediaSizeBytes = 0;
  let fileCount = 0;
  try {
    for await (const part of req.parts({ limits: { fileSize: MAX_ATTACHMENT_BYTES, files: 1 } })) {
      if (part.type === 'field') {
        if (
          !['content', 'reply_to_message_id', ...extraFields].includes(part.fieldname) ||
          typeof part.value !== 'string' ||
          part.value.length > 8000
        ) {
          throw Object.assign(new Error('Invalid message payload'), { statusCode: 400 });
        }
        fields[part.fieldname] = part.value;
        continue;
      }
      fileCount++;
      if (part.fieldname !== 'media' || fileCount !== 1)
        throw Object.assign(new Error('Invalid media upload'), { statusCode: 400 });
      mediaKey = randomUUID();
      mediaFileName = safeFileName(part.filename);
      mediaMime = safeMime(part.mimetype);
      const digest = createHash('sha256');
      const prefix: Buffer[] = [];
      let prefixLength = 0;
      const inspector = new Transform({
        transform(chunk: Buffer | Uint8Array, _encoding, callback) {
          const bytes = Buffer.from(chunk);
          mediaSizeBytes += bytes.byteLength;
          digest.update(bytes);
          if (prefixLength < 64 * 1024) {
            const sample = bytes.subarray(0, 64 * 1024 - prefixLength);
            prefix.push(sample);
            prefixLength += sample.length;
          }
          callback(null, bytes);
        },
      });
      const passThrough = new PassThrough();
      if (!storage.putStream)
        throw new MediaStorageError('Attachment storage does not support streamed uploads');
      const transfer = pipeline(part.file, inspector, passThrough);
      const [transferred, stored] = await Promise.allSettled([
        transfer,
        storage.putStream(mediaKey, passThrough, MAX_ATTACHMENT_BYTES),
      ]);
      if (stored.status === 'rejected')
        throw new MediaStorageError('Attachment storage write failed', { cause: stored.reason });
      if (transferred.status === 'rejected') throw transferred.reason;
      if (part.file.truncated) throw new MediaTooLargeError('Media exceeds the 10 MiB limit');
      if (prefixLength === 0)
        throw Object.assign(new Error('Media file is empty'), { statusCode: 400 });
      const detectedMime = sniffMime(Buffer.concat(prefix, prefixLength));
      if (!mimeMatchesSignature(mediaMime, detectedMime))
        throw Object.assign(new Error('Media content does not match its declared file type'), {
          statusCode: 400,
        });
      if (mediaMime === 'application/octet-stream' && detectedMime) mediaMime = detectedMime;
      mediaDigest = digest.digest('hex');
      if (!scanner) throw new MalwareScannerUnavailableError();
      const scanResult = await scanStoredAttachment(storage, mediaKey, scanner);
      if (scanResult.status === 'infected')
        throw new MediaScanInfectedError('Attachment was blocked by the malware scanner');
    }
    if (fileCount === 0) mediaKey = null;
    return {
      fields,
      mediaKey,
      mediaMime,
      mediaFileName,
      mediaDigest,
      mediaSizeBytes: mediaKey ? mediaSizeBytes : null,
    };
  } catch (error) {
    if (mediaKey) await storage.delete(mediaKey).catch(() => undefined);
    throw error;
  }
}

export async function scanStoredAttachment(
  storage: AttachmentStorage,
  key: string,
  scanner: AttachmentScanner
) {
  const stream = await storage.getStream?.(key);
  if (stream) return scanner.scan(stream);
  const bytes = await storage.get(key);
  if (!bytes) throw new MediaStorageObjectMissingError('Attachment was not found in storage');
  return scanner.scan(Readable.from([bytes]));
}

export async function readStoredAttachmentBounded(
  storage: AttachmentStorage,
  key: string,
  maxBytes: number
): Promise<Buffer | null> {
  const stream = await storage.getStream?.(key);
  if (!stream) {
    const bytes = await storage.get(key);
    if (bytes && bytes.byteLength > maxBytes)
      throw new MediaTooLargeError('Media exceeds the 10 MiB limit');
    return bytes;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk as Uint8Array);
    total += bytes.byteLength;
    if (total > maxBytes) {
      stream.destroy();
      throw new MediaTooLargeError('Media exceeds the 10 MiB limit');
    }
    chunks.push(bytes);
  }
  return total === 0 ? null : Buffer.concat(chunks, total);
}

export async function reconcileAmbiguousOutboundMessage(input: {
  db: Knex;
  companyId: number;
  conversationId: number;
  externalId: string;
  content: string;
  messageType: string;
  timestamp: string;
}): Promise<boolean> {
  const timestampMs = Date.parse(input.timestamp);
  if (!Number.isFinite(timestampMs)) return false;
  const existing = await input
    .db('whatsapp_messages')
    .where({ company_id: input.companyId, external_id: input.externalId })
    .first();
  const pending = await input
    .db('whatsapp_messages')
    .where({
      company_id: input.companyId,
      conversation_id: input.conversationId,
      direction: 'outbound',
      message_type: input.messageType,
    })
    .where((builder: Knex.QueryBuilder) =>
      input.content
        ? builder.where('content', input.content)
        : builder.where('content', '').orWhereNull('content')
    )
    .whereIn('status', ['unknown', 'sending'])
    .where('external_id', 'like', 'pending:%');
  const candidates = pending.filter((message) => {
    const createdAt = Date.parse(String(message.create_date ?? ''));
    return (
      Number.isFinite(createdAt) &&
      Math.abs(createdAt - timestampMs) <= AMBIGUOUS_SEND_MATCH_WINDOW_MS
    );
  });
  if (candidates.length !== 1) return false;
  const candidate = candidates[0]!;
  const updateCandidate = async (db: Knex): Promise<number> =>
    Number(
      await db('whatsapp_messages')
        .where({
          id: candidate.id,
          company_id: input.companyId,
          status: candidate.status,
          external_id: candidate.external_id,
        })
        .update({
          external_id: input.externalId.slice(0, 255),
          status: 'sent',
          retryable: false,
          last_error: null,
          write_date: new Date().toISOString(),
        })
    );
  if (!existing) return (await updateCandidate(input.db)) === 1;

  // A concurrent history sync may have inserted GoWA's echo before this request claimed the
  // pending row. Collapse only an exact, uniquely matched outbound duplicate inside one transaction.
  const existingTime = Date.parse(String(existing.create_date ?? ''));
  const duplicateMatches =
    existing.id !== candidate.id &&
    existing.company_id === input.companyId &&
    existing.conversation_id === input.conversationId &&
    existing.direction === 'outbound' &&
    existing.message_type === input.messageType &&
    (existing.content ?? '') === input.content &&
    Number.isFinite(existingTime) &&
    Math.abs(existingTime - timestampMs) <= AMBIGUOUS_SEND_MATCH_WINDOW_MS;
  if (!duplicateMatches) return false;
  return input.db.transaction(async (trx) => {
    const deleted = await trx('whatsapp_messages')
      .where({
        id: existing.id,
        company_id: input.companyId,
        external_id: input.externalId,
      })
      .delete();
    if (Number(deleted) !== 1) return false;
    const updated = await updateCandidate(trx);
    if (updated !== 1) throw new Error('Ambiguous WhatsApp message changed during reconciliation');
    return true;
  });
}

export async function gowaDeviceStatus(
  deviceId: string,
  knownPhoneNumber?: string | null
): Promise<GoWADeviceStatus> {
  const status = await gowaRequest<GoWADeviceStatus>(
    `/devices/${encodeURIComponent(deviceId)}/status`
  );
  if (status.jid) {
    deviceStatusJidRetryAfter.delete(deviceId);
    return status;
  }
  if (!status.is_logged_in) {
    deviceStatusJidRetryAfter.delete(deviceId);
    return status;
  }
  if (knownPhoneNumber) return status;

  const now = Date.now();
  if ((deviceStatusJidRetryAfter.get(deviceId) ?? 0) > now) return status;
  // This enrichment is optional; suppress repeated failures so polling cannot
  // open the shared GoWA circuit breaker when account details are unavailable.
  deviceStatusJidRetryAfter.set(deviceId, now + DEVICE_STATUS_JID_RETRY_COOLDOWN_MS);

  // GoWA v9.6 may omit jid from the device-scoped status endpoint while
  // /app/status includes it when the device is selected with X-Device-Id.
  // This lookup is only used to enrich the account phone number; it must not
  // make a healthy connection appear unavailable if the optional lookup fails.
  try {
    const appStatus = await gowaRequest<GoWADeviceStatus>('/app/status', { deviceId });
    if (!appStatus.jid) return status;
    deviceStatusJidRetryAfter.delete(deviceId);
    return { ...status, jid: appStatus.jid };
  } catch {
    return status;
  }
}
