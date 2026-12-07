import type { FastifyRequest } from 'fastify';
import type { AttachmentStorage } from '@moonwitness/orm-storage';
import type { Knex } from 'knex';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { PassThrough, Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isRecord, MAX_ATTACHMENT_BYTES } from '@moonwitness/types';
import { GowaError } from '../../whatsapp/gowa-client.js';
import { sniffMime } from '../../whatsapp/media.js';
import type {
  DirectUploadStorage,
  WhatsAppReaction,
  WhatsappAction,
  WhatsappModel,
} from './types.js';
import {
  MediaEmptyError,
  MediaIncompleteError,
  MediaTooLargeError,
  rawWebhookBodies,
} from './state.js';

export const MAX_CONTACT_AVATAR_BYTES = 2 * 1024 * 1024;
export const INBOX_SYNC_PAGE_SIZE = 100;
export const INBOX_SYNC_MAX_MESSAGES_PER_POLL = 500;
export const MAX_GOWA_WEBHOOK_BYTES = 256 * 1024;
export const AMBIGUOUS_SEND_MATCH_WINDOW_MS = 2 * 60 * 1_000;
export const WHATSAPP_REACTION_EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🙏', '🔥', '🎉'] as const;
export const GOWA_MEDIA_TYPES = new Set(['image', 'video', 'audio', 'document', 'sticker']);
export const GOWA_KNOWN_NON_MEDIA_TYPES = new Set([
  'text',
  'contact',
  'location',
  'poll',
  'reaction',
  'revoked',
  'edited',
  'protocol',
  'unknown',
]);

// Provider-supplied names and topics can carry control characters and Unicode bidi overrides that
// either break Board rendering or hide a direction change inside a group name. Both patterns are a
// security boundary, not formatting, so the ranges stay explicit.
/* eslint-disable no-control-regex -- control and bidi characters are removed deliberately */
export const PROVIDER_SINGLE_LINE_CONTROL_PATTERN =
  /[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
export const PROVIDER_MULTI_LINE_CONTROL_PATTERN =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
/* eslint-enable no-control-regex */

/** S3-compatible storage can issue presigned uploads; other backends must proxy the bytes. */
export function supportsDirectUploads(storage: AttachmentStorage): storage is DirectUploadStorage {
  return (
    typeof (storage as Partial<DirectUploadStorage>).createPresignedUpload === 'function' &&
    typeof (storage as Partial<DirectUploadStorage>).head === 'function'
  );
}

export function whatsappRateLimit(max: number) {
  return {
    config: {
      rateLimit: {
        max,
        timeWindow: '1 minute',
        keyGenerator: (request: {
          auth: { companyId?: number; userId?: number } | null;
          ip: string;
        }) =>
          request.auth?.companyId && request.auth.userId
            ? `whatsapp:${request.auth.companyId}:${request.auth.userId}`
            : request.ip,
      },
    },
  };
}

export function captureGowaWebhookBody() {
  return async function captureRawBody(
    request: FastifyRequest,
    _reply: unknown,
    payload: Readable
  ): Promise<Readable> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of payload) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += bytes.length;
      if (total > MAX_GOWA_WEBHOOK_BYTES) {
        const error = new Error('GoWA webhook payload too large') as Error & { statusCode: number };
        error.statusCode = 413;
        throw error;
      }
      chunks.push(bytes);
    }
    const raw = Buffer.concat(chunks, total);
    rawWebhookBodies.set(request, raw);
    return Readable.from([raw]);
  };
}

export function validGowaWebhookSignature(raw: Buffer, signature: unknown): boolean {
  const secret = process.env.WHATSAPP_WEBHOOK_SECRET;
  if (!secret || typeof signature !== 'string' || !/^sha256=[a-f0-9]{64}$/iu.test(signature))
    return false;
  const supplied = Buffer.from(signature.slice('sha256='.length), 'hex');
  const expected = createHmac('sha256', secret).update(raw).digest();
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export function safeFileName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const sanitized = value.replace(/[\\/"\p{Cc}]/gu, '_').slice(0, 255);
  return sanitized || null;
}

export async function readLimitedMedia(response: Response): Promise<Buffer> {
  const rawDeclaredLength = response.headers.get('content-length');
  const declaredLength = rawDeclaredLength === null ? NaN : Number(rawDeclaredLength);
  const canVerifyLength =
    Number.isSafeInteger(declaredLength) &&
    declaredLength >= 0 &&
    (!response.headers.has('content-encoding') ||
      response.headers.get('content-encoding') === 'identity');
  if (Number.isFinite(declaredLength) && declaredLength > MAX_ATTACHMENT_BYTES) {
    await response.body?.cancel();
    throw new MediaTooLargeError('Media exceeds the 10 MiB limit');
  }
  if (!response.body) throw new Error('WhatsApp gateway returned an empty media body');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_ATTACHMENT_BYTES) {
        await reader.cancel();
        throw new MediaTooLargeError('Media exceeds the 10 MiB limit');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (canVerifyLength && totalBytes !== declaredLength)
    throw new MediaIncompleteError('WhatsApp gateway returned incomplete media');
  return Buffer.concat(chunks, totalBytes);
}

export function createMediaInspector(headers: Headers) {
  const rawDeclaredLength = headers.get('content-length');
  const declaredLength = rawDeclaredLength === null ? NaN : Number(rawDeclaredLength);
  const canVerifyLength =
    Number.isSafeInteger(declaredLength) &&
    declaredLength >= 0 &&
    (!headers.has('content-encoding') || headers.get('content-encoding') === 'identity');
  if (Number.isFinite(declaredLength) && declaredLength > MAX_ATTACHMENT_BYTES)
    throw new MediaTooLargeError('Media exceeds the 10 MiB limit');

  let totalBytes = 0;
  let prefixBytes = 0;
  const prefix: Buffer[] = [];
  const transform = new Transform({
    transform(chunk: Buffer | Uint8Array, _encoding, callback) {
      const bytes = Buffer.from(chunk);
      totalBytes += bytes.byteLength;
      if (totalBytes > MAX_ATTACHMENT_BYTES) {
        callback(new MediaTooLargeError('Media exceeds the 10 MiB limit'));
        return;
      }
      if (prefixBytes < 64 * 1024) {
        const sample = bytes.subarray(0, 64 * 1024 - prefixBytes);
        prefix.push(sample);
        prefixBytes += sample.byteLength;
      }
      callback(null, bytes);
    },
    flush(callback) {
      if (canVerifyLength && totalBytes !== declaredLength) {
        callback(new MediaIncompleteError('WhatsApp gateway returned incomplete media'));
        return;
      }
      callback();
    },
  });
  return {
    transform,
    getPrefix: () => Buffer.concat(prefix, prefixBytes),
    getSize: () => totalBytes,
  };
}

export async function peekReadable(
  source: Readable,
  maxPrefixBytes = 64 * 1024
): Promise<{ prefix: Buffer; stream: Readable }> {
  const iterator = source[Symbol.asyncIterator]();
  const prefix: Buffer[] = [];
  let prefixBytes = 0;
  let remainder: Buffer | null = null;
  while (prefixBytes < maxPrefixBytes) {
    const next = await iterator.next();
    if (next.done) break;
    const chunk = Buffer.from(next.value);
    const length = Math.min(chunk.byteLength, maxPrefixBytes - prefixBytes);
    prefix.push(chunk.subarray(0, length));
    prefixBytes += length;
    if (length < chunk.byteLength) {
      remainder = chunk.subarray(length);
      break;
    }
  }
  const head = Buffer.concat(prefix, prefixBytes);
  const stream = Readable.from(
    (async function* () {
      if (head.length) yield head;
      if (remainder?.length) yield remainder;
      while (true) {
        const next = await iterator.next();
        if (next.done) return;
        yield next.value;
      }
    })()
  );
  return { prefix: head, stream };
}

export function limitReadable(source: Readable, maxBytes: number): Readable {
  return Readable.from(
    (async function* () {
      let totalBytes = 0;
      for await (const chunk of source) {
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) throw new MediaTooLargeError('Media exceeds the 10 MiB limit');
        yield chunk;
      }
    })()
  );
}

export function id(value: string): number | null {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function providerTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : null;
}

export function trustedWhatsAppAvatarUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > 4096) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.hostname !== 'pps.whatsapp.net'
    )
      return null;
    return url;
  } catch {
    return null;
  }
}

export function providerReplyId(value: unknown): string | null {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return null;
    }
  }
  if (!isRecord(value)) return null;
  const id = value.replied_to_id;
  return typeof id === 'string' && id.length > 0 && id.length <= 255 ? id : null;
}

export function normalizedReactions(value: unknown): WhatsAppReaction[] {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  return value
    .filter(isRecord)
    .flatMap((reaction) => {
      if (
        typeof reaction.emoji !== 'string' ||
        reaction.emoji.length > 32 ||
        reaction.emoji.trim() === '' ||
        /\p{Cc}/u.test(reaction.emoji)
      )
        return [];
      return [
        {
          emoji: reaction.emoji,
          sender_jid:
            typeof reaction.sender_jid === 'string' ? reaction.sender_jid.slice(0, 255) : null,
          ...(typeof reaction.sender_display_name === 'string'
            ? { sender_display_name: reaction.sender_display_name.slice(0, 255) }
            : {}),
          is_from_me: reaction.is_from_me === true,
          timestamp: providerTimestamp(reaction.timestamp),
        },
      ];
    })
    .slice(-100);
}

export function mediaDefaultMime(type: string): string | null {
  switch (type) {
    case 'image':
      return 'image/jpeg';
    case 'video':
      return 'video/mp4';
    case 'audio':
      return 'audio/ogg';
    case 'document':
      return 'application/octet-stream';
    default:
      return null;
  }
}

export function classifyGoWaMessageType(
  rawType: unknown,
  viewOnce = false
): {
  messageType: 'text' | 'image' | 'video' | 'audio' | 'document' | 'sticker';
  providerType: string | null;
} {
  const value = typeof rawType === 'string' ? rawType.trim().toLowerCase() : '';
  if (viewOnce || value === 'view_once' || value.startsWith('view_once_')) {
    return { messageType: 'text', providerType: 'view_once' };
  }
  if (GOWA_MEDIA_TYPES.has(value)) {
    return {
      messageType: value as 'image' | 'video' | 'audio' | 'document' | 'sticker',
      providerType: null,
    };
  }
  if (!value || value === 'text') return { messageType: 'text', providerType: null };
  if (GOWA_KNOWN_NON_MEDIA_TYPES.has(value)) return { messageType: 'text', providerType: value };
  return {
    messageType: 'text',
    providerType: /^[a-z][a-z0-9_]{0,39}$/u.test(value) ? value : 'unsupported',
  };
}

export function parseGroupInviteLink(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 512) return null;
  try {
    const url = new URL(value.trim());
    if (
      url.protocol !== 'https:' ||
      url.hostname !== 'chat.whatsapp.com' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !/^\/[A-Za-z0-9_-]{8,128}$/u.test(url.pathname)
    )
      return null;
    return `https://chat.whatsapp.com${url.pathname}`;
  } catch {
    return null;
  }
}

export function canPerformWhatsAppAction(
  auth: {
    role: string;
    groupPermissions: readonly { model_name: string; create: boolean; write: boolean }[];
  },
  model: WhatsappModel,
  action: WhatsappAction
): boolean {
  if (auth.role === 'system' || auth.role === 'superadmin') return true;
  return auth.groupPermissions.some((grant) => grant.model_name === model && grant[action]);
}

export function requireWhatsAppAction(
  req: {
    auth: {
      role: string;
      groupPermissions: readonly { model_name: string; create: boolean; write: boolean }[];
    } | null;
  },
  reply: { code: (n: number) => { send: (x: unknown) => unknown } },
  model: WhatsappModel,
  action: WhatsappAction
): boolean {
  if (req.auth && canPerformWhatsAppAction(req.auth, model, action)) return true;
  reply
    .code(403)
    .send({ success: false, error: 'You do not have permission to perform this WhatsApp action' });
  return false;
}

export function whatsappGatewayFailure(error: unknown, step: string): string {
  const upstreamStatus = error instanceof GowaError ? error.statusCode : undefined;
  const upstreamCode =
    error instanceof GowaError &&
    error.upstreamCode &&
    /^[a-z0-9_-]{1,40}$/iu.test(error.upstreamCode)
      ? error.upstreamCode
      : undefined;
  const category =
    upstreamStatus === 401 || upstreamStatus === 403
      ? 'GoWA menolak autentikasi. Periksa username dan password gateway.'
      : upstreamStatus === 404
        ? 'Device atau endpoint GoWA tidak ditemukan.'
        : upstreamStatus === 429
          ? 'GoWA sedang membatasi permintaan. Coba lagi sebentar.'
          : upstreamStatus !== undefined && upstreamStatus >= 500
            ? 'GoWA mengalami gangguan sementara. Coba lagi sebentar.'
            : error instanceof Error && error.name === 'TimeoutError'
              ? 'GoWA tidak merespons sebelum batas waktu.'
              : upstreamStatus === undefined
                ? 'GoWA tidak dapat dijangkau. Periksa URL dan jaringan API.'
                : 'Permintaan GoWA ditolak.';
  return `${category} (tahap: ${step}${upstreamStatus === undefined ? '' : `, HTTP ${upstreamStatus}`}${
    upstreamCode ? `, kode ${upstreamCode}` : ''
  }).`;
}

export function whatsappPermissions(auth: {
  role: string;
  groupPermissions: readonly { model_name: string; create: boolean; write: boolean }[];
}) {
  return {
    manage: canPerformWhatsAppAction(auth, 'whatsapp.account', 'write'),
    manageConversations: canPerformWhatsAppAction(auth, 'whatsapp.conversation', 'write'),
    createConversation: canPerformWhatsAppAction(auth, 'whatsapp.conversation', 'create'),
    send: canPerformWhatsAppAction(auth, 'whatsapp.message', 'create'),
    manageMessages: canPerformWhatsAppAction(auth, 'whatsapp.message', 'write'),
  };
}

export async function streamResponseToStorage(
  response: Response,
  storage: AttachmentStorage,
  key: string
): Promise<{ mime: string; size: number }> {
  if (!response.body) throw new Error('WhatsApp gateway returned an empty media body');
  const readable = Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
  let inspector: ReturnType<typeof createMediaInspector>;
  try {
    inspector = createMediaInspector(response.headers);
  } catch (error) {
    await response.body.cancel().catch(() => undefined);
    throw error;
  }
  const passThrough = new PassThrough();
  const transfer = pipeline(readable, inspector.transform, passThrough);
  const storing = storage.putStream!(key, passThrough, MAX_ATTACHMENT_BYTES);
  try {
    await Promise.all([transfer, storing]);
  } catch (error) {
    readable.destroy(error instanceof Error ? error : undefined);
    passThrough.destroy(error instanceof Error ? error : undefined);
    await Promise.allSettled([transfer, storing]);
    await storage.delete(key).catch(() => undefined);
    throw error;
  }
  if (inspector.getPrefix().length === 0) {
    await storage.delete(key).catch(() => undefined);
    throw new MediaEmptyError('WhatsApp gateway returned empty media');
  }
  return {
    mime: sniffMime(inspector.getPrefix()) ?? 'application/octet-stream',
    size: inspector.getSize(),
  };
}

export async function readBoundedAvatar(response: Response): Promise<Buffer> {
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_CONTACT_AVATAR_BYTES) {
    await response.body?.cancel();
    throw new Error('Contact avatar exceeds the allowed size');
  }
  if (!response.body) throw new Error('Contact avatar response is empty');
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_CONTACT_AVATAR_BYTES) {
        await reader.cancel();
        throw new Error('Contact avatar exceeds the allowed size');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

/** Writes a WhatsApp audit row. Keeps the original request-based signature used by the routes. */
export async function recordWhatsAppAudit(
  req: FastifyRequest,
  model: WhatsappModel,
  operation: string,
  recordId: number,
  companyId: number,
  trx?: Knex.Transaction
): Promise<void> {
  const audit = trx ? trx('audit_logs') : req.server.db('audit_logs');
  await audit.insert({
    model,
    record_id: recordId,
    operation,
    actor_id: req.auth?.userId ?? null,
    changes: JSON.stringify({ area: 'whatsapp', company_id: companyId }),
  });
}
