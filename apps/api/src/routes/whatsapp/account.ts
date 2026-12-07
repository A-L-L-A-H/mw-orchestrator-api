/**
 * GoWA account lifecycle: webhook intake, connection status, connect/disconnect, and the* agent roster the conversation UI uses for assignment.
 *
 * 7 route handlers, moved verbatim from whatsapp.routes.ts.
 * Registration order lives in index.ts; do not reorder or rename the exports.
 */
import type { FastifyInstance } from 'fastify';

// >>> managed imports (scripts/.emit-whatsapp-imports.mjs)
import { WhatsappAccount, WhatsappConversation, WhatsappStatus } from '../../whatsapp/models.js';
import { GowaError, gowaBinary, gowaOriginPath, gowaRequest } from '../../whatsapp/gowa-client.js';
import { mediaType, safeMime } from '../../whatsapp/media.js';
import { createHash } from 'node:crypto';
import { OutboxEvent } from '@moonwitness/jobs';
import { enqueueNotification } from '@moonwitness/orm-notification';
import { isRecord } from '@moonwitness/types';
import { WHATSAPP_STATUS_PUBLISH_EVENT } from '../../whatsapp/outbox-consumer.js';
import { attachPrivateLidAlias } from '../../whatsapp/conversation-identity.js';
import { recordWhatsAppMediaTransfer } from '../../observability/metrics.js';
import { requireCompany } from '../../http/guards.js';
import { whatsappLogErrorContext } from '../../whatsapp/log-redaction.js';
import {
  gowaDeviceStatus,
  parseOutgoingUpload,
  reconcileAmbiguousOutboundMessage,
} from './shared.js';
import {
  MAX_GOWA_WEBHOOK_BYTES,
  captureGowaWebhookBody,
  classifyGoWaMessageType,
  mediaDefaultMime,
  providerReplyId,
  providerTimestamp,
  recordWhatsAppAudit,
  requireWhatsAppAction,
  supportsDirectUploads,
  validGowaWebhookSignature,
  whatsappGatewayFailure,
  whatsappPermissions,
  whatsappRateLimit,
} from './helpers.js';
import { rawWebhookBodies } from './state.js';
import type { OutgoingUpload, WhatsappRouteContext } from './types.js';
// <<< managed imports

export function route0(app: FastifyInstance, ctx: WhatsappRouteContext): void {
  app.post<{ Params: { deviceId: string } }>(
    '/whatsapp/gowa/webhook/:deviceId',
    { bodyLimit: MAX_GOWA_WEBHOOK_BYTES, preParsing: captureGowaWebhookBody() },
    async (req, reply) => {
      const raw = rawWebhookBodies.get(req);
      if (!raw || !validGowaWebhookSignature(raw, req.headers['x-hub-signature-256']))
        return reply.code(401).send({ success: false, error: 'Invalid webhook signature' });
      const account = await WhatsappAccount.query().findOne({
        gateway_device_id: req.params.deviceId,
      });
      if (!account) return reply.code(404).send({ success: false, error: 'Unknown device' });
      const body = req.body as {
        event?: unknown;
        session_id?: unknown;
        payload?: Record<string, unknown>;
      } | null;
      if (body?.session_id !== account.gateway_device_id)
        return reply.code(403).send({ success: false, error: 'Webhook device mismatch' });
      if (body?.event === 'group.participants') {
        const payload = body.payload;
        const groupJid = typeof payload?.chat_id === 'string' ? payload.chat_id : '';
        const type = payload?.type;
        const jids = Array.isArray(payload?.jids) ? payload.jids : [];
        if (
          !/^[^\s@\p{Cc}\p{Cf}]{1,200}@g\.us$/u.test(groupJid) ||
          !['join', 'leave', 'promote', 'demote'].includes(String(type)) ||
          jids.length > 500 ||
          jids.some(
            (jid) =>
              typeof jid !== 'string' ||
              !/^[^\s@\p{Cc}\p{Cf}]{1,200}@(s\.whatsapp\.net|lid)$/u.test(jid)
          )
        )
          return reply.code(204).send();
        const conversation = await app
          .db('whatsapp_conversations')
          .where({
            company_id: account.company_id,
            account_id: account.id,
            jid: groupJid,
            is_group: true,
          })
          .first('id');
        if (conversation) {
          const eventTimestamp =
            typeof (body as { timestamp?: unknown }).timestamp === 'string' &&
            Number.isFinite(Date.parse((body as { timestamp: string }).timestamp))
              ? new Date((body as { timestamp: string }).timestamp).toISOString()
              : new Date().toISOString();
          const participants = [...new Set(jids as string[])].sort();
          const actionLabels: Record<string, string> = {
            join: 'joined the group',
            leave: 'left the group',
            promote: 'became an admin',
            demote: 'is no longer an admin',
          };
          const eventContent = `${participants.join(', ')} ${actionLabels[String(type)]}`.slice(
            0,
            8_000
          );
          const externalId = `group-event:${createHash('sha256')
            .update(`${groupJid}\n${String(type)}\n${eventTimestamp}\n${participants.join('\n')}`)
            .digest('hex')}`;
          await app.db.transaction(async (trx) => {
            await trx('whatsapp_conversations')
              .where({ id: conversation.id, company_id: account.company_id })
              .update({
                group_metadata_synced_at: null,
                write_date: new Date().toISOString(),
              });
            const inserted = await trx('whatsapp_messages')
              .insert({
                company_id: account.company_id,
                account_id: account.id,
                conversation_id: conversation.id,
                external_id: externalId,
                direction: 'inbound',
                message_type: 'text',
                provider_type: `group_event_${String(type)}`,
                content: eventContent,
                status: 'received',
                create_date: eventTimestamp,
                write_date: eventTimestamp,
              })
              .onConflict(['company_id', 'external_id'])
              .ignore()
              .returning(['id']);
            if (inserted.length) {
              await trx('whatsapp_conversations')
                .where({ id: conversation.id, company_id: account.company_id })
                .where((query) =>
                  query
                    .whereNull('last_message_at')
                    .orWhere('last_message_at', '<=', eventTimestamp)
                )
                .update({
                  last_message: eventContent,
                  last_message_at: eventTimestamp,
                  write_date: new Date().toISOString(),
                });
            }
          });
        }
        return reply.code(204).send();
      }
      if (body?.event === 'message.edited') {
        const payload = body.payload;
        const originalId =
          typeof payload?.original_message_id === 'string'
            ? payload.original_message_id.slice(0, 255)
            : '';
        const editedText = typeof payload?.body === 'string' ? payload.body.slice(0, 8000) : null;
        if (originalId && editedText !== null) {
          const target = (await app
            .db('whatsapp_messages')
            .select('id', 'conversation_id', 'content')
            .where({
              company_id: account.company_id,
              account_id: account.id,
              external_id: originalId,
            })
            .where({ message_type: 'text', is_deleted: false })
            .whereNull('provider_type')
            .first()) as
            { id: number; conversation_id: number; content: string | null } | undefined;
          if (target) {
            await app
              .db('whatsapp_messages')
              .where({ id: target.id, company_id: account.company_id })
              .update({
                content: editedText,
                is_edited: true,
                write_date: new Date().toISOString(),
              });
            await app
              .db('whatsapp_conversations')
              .where({
                id: target.conversation_id,
                company_id: account.company_id,
                last_message: target.content,
              })
              .update({ last_message: editedText, write_date: new Date().toISOString() });
          }
        }
        return reply.code(204).send();
      }
      if (body?.event === 'message.revoked' || body?.event === 'message.deleted') {
        const payload = body.payload;
        const targetId =
          typeof payload?.revoked_message_id === 'string'
            ? payload.revoked_message_id.slice(0, 255)
            : typeof payload?.deleted_message_id === 'string'
              ? payload.deleted_message_id.slice(0, 255)
              : '';
        if (targetId) {
          const target = (await app
            .db('whatsapp_messages')
            .select(
              'id',
              'media_key',
              'media_thumbnail_key',
              'conversation_id',
              'content',
              'media_file_name',
              'message_type'
            )
            .where({
              company_id: account.company_id,
              account_id: account.id,
              external_id: targetId,
            })
            .first()) as
            | {
                id: number;
                media_key: string | null;
                media_thumbnail_key: string | null;
                conversation_id: number;
                content: string | null;
                media_file_name: string | null;
                message_type: string;
              }
            | undefined;
          if (target) {
            await app
              .db('whatsapp_messages')
              .where({ id: target.id, company_id: account.company_id })
              .update({
                is_deleted: true,
                content: 'This message was deleted',
                media_mime_type: null,
                media_file_name: null,
                reactions: '[]',
                write_date: new Date().toISOString(),
              });
            await app
              .db('whatsapp_conversations')
              .where({ id: target.conversation_id, company_id: account.company_id })
              .whereIn('last_message', [
                ...new Set(
                  [target.content, target.media_file_name, `[${target.message_type}]`].filter(
                    (value): value is string => Boolean(value)
                  )
                ),
              ])
              .update({
                last_message: 'This message was deleted',
                write_date: new Date().toISOString(),
              });
            if (target.media_key) {
              await Promise.all(
                [target.media_key, target.media_thumbnail_key]
                  .filter((key): key is string => Boolean(key))
                  .map((key) => ctx.options.attachmentStorage.delete(key))
              )
                .then(async () => {
                  await app
                    .db('whatsapp_messages')
                    .where({ id: target.id, company_id: account.company_id, is_deleted: true })
                    .update({
                      media_key: null,
                      media_thumbnail_key: null,
                      write_date: new Date().toISOString(),
                    });
                })
                .catch((error: unknown) => {
                  req.log.warn(
                    { error: whatsappLogErrorContext(error) },
                    'WhatsApp revoked media cleanup failed'
                  );
                });
            }
          }
        }
        return reply.code(204).send();
      }
      if (body?.event === 'message') {
        const payload = body.payload;
        const externalId = typeof payload?.id === 'string' ? payload.id.slice(0, 255) : '';
        const providerJid = typeof payload?.chat_id === 'string' ? payload.chat_id : '';
        const timestamp = providerTimestamp(payload?.timestamp);
        const fromMe = payload?.is_from_me === true;
        const senderJid = typeof payload?.from === 'string' ? payload.from.slice(0, 255) : null;
        const isGroup = providerJid.endsWith('@g.us');
        const jid =
          !isGroup &&
          !fromMe &&
          typeof senderJid === 'string' &&
          /^[^\s@]{1,200}@s\.whatsapp\.net$/u.test(senderJid) &&
          providerJid.endsWith('@lid')
            ? senderJid
            : providerJid;
        const fromLid =
          typeof payload?.from_lid === 'string' && /^[^\s@]{1,200}@lid$/u.test(payload.from_lid)
            ? payload.from_lid
            : null;
        const chatLid =
          typeof payload?.chat_lid === 'string' && /^[^\s@]{1,200}@lid$/u.test(payload.chat_lid)
            ? payload.chat_lid
            : null;
        const lidAliasJids =
          !isGroup && !fromMe && senderJid === jid
            ? [
                ...new Set(
                  [fromLid, chatLid, providerJid.endsWith('@lid') ? providerJid : null].filter(
                    (value): value is string => Boolean(value)
                  )
                ),
              ]
            : [];
        if (!externalId || !/^[^\s@]{1,200}@(s\.whatsapp\.net|g\.us|lid)$/u.test(jid) || !timestamp)
          return reply.code(204).send();
        const mediaField = ['image', 'video', 'video_note', 'audio', 'document', 'sticker'].find(
          (field) => {
            const value = payload?.[field];
            return (
              (typeof value === 'string' && value.length > 0) ||
              (value !== null && typeof value === 'object')
            );
          }
        );
        const structuredField = [
          'contact',
          'location',
          'live_location',
          'poll',
          'call',
          'event',
          'protocol',
        ].find((field) => payload?.[field] !== undefined && payload[field] !== null);
        const viewOnce = payload?.view_once === true || payload?.is_view_once === true;
        const typeInfo = classifyGoWaMessageType(
          viewOnce
            ? 'view_once'
            : mediaField === 'video_note'
              ? 'video'
              : (mediaField ?? payload?.media_type ?? structuredField),
          viewOnce
        );
        const messageType = typeInfo.messageType;
        const providerType = typeInfo.providerType;
        const mediaValue = mediaField ? payload?.[mediaField] : null;
        const mediaCaption =
          isRecord(mediaValue) && typeof mediaValue.caption === 'string'
            ? mediaValue.caption
            : typeof payload?.caption === 'string'
              ? payload.caption
              : '';
        const content =
          providerType === 'view_once'
            ? 'View-once media'
            : typeof payload?.body === 'string' && payload.body.length > 0
              ? payload.body.slice(0, 8000)
              : mediaCaption.slice(0, 8000);
        const messageSenderDisplayName =
          typeof payload?.sender_display_name === 'string' && payload.sender_display_name.trim()
            ? payload.sender_display_name.trim().slice(0, 255)
            : typeof payload?.from_name === 'string' && payload.from_name.trim()
              ? payload.from_name.trim().slice(0, 255)
              : null;
        const replyToExternalId = providerReplyId(payload?.context_metadata);
        const chatName = typeof payload?.chat_name === 'string' ? payload.chat_name.trim() : '';
        const senderDisplayName =
          typeof payload?.sender_display_name === 'string'
            ? payload.sender_display_name.trim()
            : '';
        const fromName = typeof payload?.from_name === 'string' ? payload.from_name.trim() : '';
        const preserveConversationName =
          isGroup || fromMe || (!chatName && !senderDisplayName && !fromName);
        const conversationName =
          chatName || (preserveConversationName ? jid : senderDisplayName || fromName || jid);
        await app.db.transaction(async (trx) => {
          let conversationJid = jid;
          if (!isGroup && jid.endsWith('@lid')) {
            const knownAlias = (await trx('whatsapp_conversation_aliases')
              .select('conversation_id')
              .where({ company_id: account.company_id, alias_jid: jid })
              .first()) as { conversation_id: number } | undefined;
            if (knownAlias) {
              const knownConversation = (await trx('whatsapp_conversations')
                .select('jid')
                .where({ company_id: account.company_id, id: knownAlias.conversation_id })
                .first()) as { jid: string } | undefined;
              if (
                knownConversation &&
                /^[^\s@]{1,200}@s\.whatsapp\.net$/u.test(knownConversation.jid)
              ) {
                conversationJid = knownConversation.jid;
              }
            }
          }
          const [conversation] = await trx('whatsapp_conversations')
            .insert({
              company_id: account.company_id,
              account_id: account.id,
              jid: conversationJid,
              name: conversationName.slice(0, 255),
              is_group: isGroup,
              unread_count: 0,
              last_message:
                content ||
                (providerType ? `[${providerType}]` : mediaField ? `[${mediaField}]` : ''),
              last_message_at: timestamp,
            })
            .onConflict(['company_id', 'jid'])
            .merge({
              account_id: account.id,
              name:
                preserveConversationName && !chatName
                  ? trx.raw('whatsapp_conversations.name')
                  : conversationName.slice(0, 255),
              is_group: isGroup,
              last_message: trx.raw(
                'CASE WHEN whatsapp_conversations.last_message_at IS NULL OR excluded.last_message_at > whatsapp_conversations.last_message_at THEN excluded.last_message ELSE whatsapp_conversations.last_message END'
              ),
              last_message_at: trx.raw(
                'CASE WHEN whatsapp_conversations.last_message_at IS NULL OR excluded.last_message_at > whatsapp_conversations.last_message_at THEN excluded.last_message_at ELSE whatsapp_conversations.last_message_at END'
              ),
              write_date: new Date().toISOString(),
            })
            .returning(['id']);
          const storedConversation =
            conversation ??
            (await trx('whatsapp_conversations')
              .where({ company_id: account.company_id, jid: conversationJid })
              .first('id'));
          if (!storedConversation) throw new Error('GoWA webhook conversation upsert failed');
          let conversationId = Number(storedConversation.id);
          for (const aliasJid of lidAliasJids) {
            conversationId = await attachPrivateLidAlias(
              trx,
              account.company_id,
              conversationId,
              conversationJid,
              aliasJid
            );
          }
          if (
            fromMe &&
            (await reconcileAmbiguousOutboundMessage({
              db: trx,
              companyId: account.company_id,
              conversationId,
              externalId,
              content,
              messageType,
              timestamp,
            }))
          )
            return;
          const inserted = await trx('whatsapp_messages')
            .insert({
              company_id: account.company_id,
              account_id: account.id,
              conversation_id: conversationId,
              external_id: externalId,
              direction: fromMe ? 'outbound' : 'inbound',
              message_type: messageType,
              provider_type: providerType,
              content,
              status: fromMe ? 'sent' : 'received',
              media_mime_type:
                mediaField && !providerType
                  ? typeof payload?.mime_type === 'string'
                    ? safeMime(payload.mime_type)
                    : mediaDefaultMime(messageType)
                  : null,
              media_file_name:
                !providerType && typeof payload?.filename === 'string'
                  ? payload.filename.slice(0, 255)
                  : !providerType &&
                      mediaValue &&
                      typeof mediaValue === 'object' &&
                      'filename' in mediaValue &&
                      typeof mediaValue.filename === 'string'
                    ? mediaValue.filename.slice(0, 255)
                    : null,
              sender_jid: senderJid,
              sender_display_name: messageSenderDisplayName,
              reply_to_external_id: replyToExternalId,
            })
            .onConflict(['company_id', 'external_id'])
            .ignore()
            .returning(['id']);
          if (inserted.length && !fromMe) {
            await trx('whatsapp_conversations')
              .where({ id: conversationId, company_id: account.company_id })
              .increment('unread_count', 1);
            const recipients = await trx('company_memberships as membership')
              .join('users', 'users.id', 'membership.user_id')
              .where('membership.company_id', account.company_id)
              .where('users.active', true)
              .select('membership.user_id');
            for (const recipient of recipients) {
              await enqueueNotification(
                {
                  recipientId: Number(recipient.user_id),
                  companyId: Number(account.company_id),
                  templateCode: 'whatsapp.inbound_message',
                  resource: {
                    model: WhatsappConversation.modelName,
                    id: Number(conversationId),
                  },
                },
                trx
              );
            }
          }
        });
        return reply.code(204).send();
      }
      if (body?.event !== 'message.ack') return reply.code(204).send();
      const receipt = body.payload;
      const status =
        receipt?.receipt_type === 'read'
          ? 'read'
          : receipt?.receipt_type === 'delivered'
            ? 'delivered'
            : null;
      const ids = Array.isArray(receipt?.ids)
        ? [
            ...new Set(
              receipt.ids.filter(
                (value): value is string => typeof value === 'string' && value.length > 0
              )
            ),
          ].slice(0, 100)
        : [];
      if (!status || ids.length === 0) return reply.code(204).send();
      const eligibleStatuses = status === 'read' ? ['sent', 'delivered'] : ['sent'];
      for (const externalId of ids) {
        await app
          .db('whatsapp_messages')
          .where({ company_id: account.company_id, external_id: externalId, direction: 'outbound' })
          .whereIn('status', eligibleStatuses)
          .update({ status, write_date: new Date().toISOString() });
      }
      return reply.code(204).send();
    }
  );
}

export function route1(app: FastifyInstance, _ctx: WhatsappRouteContext): void {
  app.get('/whatsapp/statuses', async (req, reply) => {
    const companyId = requireCompany(req, reply);
    if (!companyId) return;
    const rows = await WhatsappStatus.query()
      .where({ company_id: companyId })
      .select(
        'id',
        'status_type',
        'content',
        'media_mime_type',
        'media_file_name',
        'media_size_bytes',
        'allow_reshare',
        'external_id',
        'status',
        'attempt_count',
        'retryable',
        'last_error',
        'published_at',
        'create_date'
      )
      .limit(50);
    return { success: true, data: rows };
  });
}

export function route2(app: FastifyInstance, ctx: WhatsappRouteContext): void {
  app.post('/whatsapp/statuses', whatsappRateLimit(5), async (req, reply) => {
    const companyId = requireCompany(req, reply);
    if (!companyId) return;
    if (!requireWhatsAppAction(req, reply, 'whatsapp.message', 'create')) return;
    const idempotencyKey = req.headers['idempotency-key'];
    if (
      typeof idempotencyKey !== 'string' ||
      idempotencyKey.length < 8 ||
      idempotencyKey.length > 128 ||
      !/^[A-Za-z0-9._:-]+$/u.test(idempotencyKey)
    ) {
      return reply.code(400).send({ success: false, error: 'A valid Idempotency-Key is required' });
    }
    let upload: OutgoingUpload;
    try {
      upload = await parseOutgoingUpload(
        req,
        ctx.options.attachmentStorage,
        ctx.attachmentScanner,
        ['allow_reshare']
      );
    } catch (error) {
      const statusCode =
        isRecord(error) && typeof error.statusCode === 'number' ? error.statusCode : 400;
      const message = error instanceof Error ? error.message : 'Invalid WhatsApp Status upload';
      return reply.code(statusCode).send({ success: false, error: message });
    }
    const content = upload.fields.content?.trim() ?? '';
    const allowReshareValue = upload.fields.allow_reshare ?? 'false';
    if (
      !['true', 'false'].includes(allowReshareValue) ||
      [...content].length > 700 ||
      (!content && !upload.mediaKey)
    ) {
      if (upload.mediaKey)
        await ctx.options.attachmentStorage.delete(upload.mediaKey).catch(() => undefined);
      return reply.code(400).send({ success: false, error: 'Invalid WhatsApp Status content' });
    }
    const allowReshare = allowReshareValue === 'true';
    let statusType: 'text' | 'image' | 'video' = 'text';
    if (upload.mediaKey) {
      const detectedType = mediaType(upload.mediaMime);
      if (detectedType !== 'image' && detectedType !== 'video') {
        await ctx.options.attachmentStorage.delete(upload.mediaKey).catch(() => undefined);
        return reply
          .code(400)
          .send({ success: false, error: 'Status media must be an image or video' });
      }
      statusType = detectedType;
    }
    if (!content && !upload.mediaKey) {
      if (upload.mediaKey)
        await ctx.options.attachmentStorage.delete(upload.mediaKey).catch(() => undefined);
      return reply.code(400).send({ success: false, error: 'Status must contain text or media' });
    }
    const requestHash = createHash('sha256')
      .update(
        JSON.stringify({
          status_type: statusType,
          content,
          allow_reshare: allowReshare,
          media_mime_type: upload.mediaMime,
          media_file_name: upload.mediaFileName,
        })
      )
      .update(upload.mediaDigest)
      .digest('hex');
    const existing = await WhatsappStatus.query().findOne({
      company_id: companyId,
      idempotency_key: idempotencyKey,
    });
    if (existing) {
      if (upload.mediaKey)
        await ctx.options.attachmentStorage.delete(upload.mediaKey).catch(() => undefined);
      if (existing.request_hash !== requestHash)
        return reply
          .code(409)
          .send({ success: false, error: 'Idempotency key was used for another Status' });
      return reply.code(202).send({ success: true, data: existing });
    }
    const account = await WhatsappAccount.query().findOne({ company_id: companyId });
    if (!account?.gateway_device_id || account.status !== 'connected') {
      if (upload.mediaKey)
        await ctx.options.attachmentStorage.delete(upload.mediaKey).catch(() => undefined);
      return reply.code(409).send({ success: false, error: 'WhatsApp account is not connected' });
    }
    const result = await app.db
      .transaction(async (trx) => {
        const inserted = await trx('whatsapp_statuses')
          .insert({
            company_id: companyId,
            account_id: account.id,
            status_type: statusType,
            content: content || null,
            media_key: upload.mediaKey,
            media_mime_type: upload.mediaKey ? upload.mediaMime : null,
            media_file_name: upload.mediaKey ? upload.mediaFileName : null,
            media_size_bytes: upload.mediaKey ? upload.mediaSizeBytes : null,
            allow_reshare: allowReshare,
            idempotency_key: idempotencyKey,
            request_hash: requestHash,
            external_id: `pending:${idempotencyKey}`.slice(0, 255),
            status: 'queued',
            attempt_count: 0,
            retryable: false,
          })
          .onConflict(['company_id', 'idempotency_key'])
          .ignore()
          .returning(['id']);
        const id = inserted[0]?.id;
        if (!id) {
          const existing = await trx('whatsapp_statuses')
            .where({ company_id: companyId, idempotency_key: idempotencyKey })
            .first('id', 'request_hash');
          if (existing?.request_hash !== requestHash)
            throw Object.assign(new Error('Idempotency key conflict'), { statusCode: 409 });
          return { id: Number(existing.id), created: false, conflict: false };
        }
        await OutboxEvent.query(trx).insert({
          event_type: WHATSAPP_STATUS_PUBLISH_EVENT,
          aggregate_model: 'whatsapp.status',
          aggregate_id: id,
          company_id: companyId,
          payload: JSON.stringify({ status_id: id }),
          status: 'pending',
          attempts: 0,
          max_attempts: 4,
          available_at: new Date().toISOString(),
        });
        await recordWhatsAppAudit(
          req,
          'whatsapp.status',
          'publish_queued',
          Number(id),
          companyId,
          trx
        );
        return { id: Number(id), created: true, conflict: false };
      })
      .catch((error: unknown) => {
        if (isRecord(error) && error.statusCode === 409)
          return { id: 0, created: false, conflict: true };
        throw error;
      });
    if (!result.created && upload.mediaKey)
      await ctx.options.attachmentStorage.delete(upload.mediaKey).catch(() => undefined);
    if (result.created && upload.mediaSizeBytes !== null)
      recordWhatsAppMediaTransfer('outbound', upload.mediaSizeBytes);
    if (result.conflict)
      return reply
        .code(409)
        .send({ success: false, error: 'Idempotency key was used for another Status' });
    const status = await WhatsappStatus.query()
      .where({ id: result.id, company_id: companyId })
      .select(
        'id',
        'status_type',
        'content',
        'media_mime_type',
        'media_file_name',
        'media_size_bytes',
        'allow_reshare',
        'status',
        'last_error',
        'create_date'
      )
      .first();
    return reply.code(202).send({ success: true, data: status });
  });
}

export function route3(app: FastifyInstance, ctx: WhatsappRouteContext): void {
  app.get('/whatsapp/account', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const companyId = requireCompany(req, reply);
    if (!companyId) return;
    const account = await WhatsappAccount.query().findOne({ company_id: companyId });
    if (!account)
      return {
        success: true,
        data: {
          status: 'disconnected',
          phone_number: null,
          qr_code: null,
          direct_uploads: supportsDirectUploads(ctx.options.attachmentStorage),
          webhook_configured: Boolean(
            process.env.WHATSAPP_WEBHOOK_URL && process.env.WHATSAPP_WEBHOOK_SECRET
          ),
          permissions: whatsappPermissions(req.auth!),
        },
      };
    let status: typeof account.status;
    let phoneNumber = account.phone_number;
    let lastError = account.last_error;
    let qrCode: string | null = null;
    let accountReadStep = 'device_status';
    // Account status is also changed by the connect flow. Avoid letting a slow
    // provider status lookup overwrite a newer QR/connection state.
    const patchIfUnchanged = async (values: Record<string, unknown>) => {
      const query = WhatsappAccount.query().where({
        id: account.id,
        company_id: companyId,
        status: account.status,
      });
      if (account.gateway_device_id === null || account.gateway_device_id === undefined)
        query.whereNull('gateway_device_id');
      else query.where('gateway_device_id', account.gateway_device_id);
      if (account.qr_code === null || account.qr_code === undefined) query.whereNull('qr_code');
      else query.where('qr_code', account.qr_code);
      if (account.phone_number === null || account.phone_number === undefined)
        query.whereNull('phone_number');
      else query.where('phone_number', account.phone_number);
      await query.patch({ ...values, write_date: new Date().toISOString() });
    };
    if (!account.gateway_device_id) {
      status = 'disconnected';
      phoneNumber = null;
      lastError =
        account.status === 'disconnected'
          ? account.last_error
          : 'WhatsApp device mapping is missing. Connect again.';
      await patchIfUnchanged({ status, phone_number: null, qr_code: null, last_error: lastError });
    } else {
      try {
        const upstream = await gowaDeviceStatus(account.gateway_device_id, account.phone_number);
        status =
          upstream.is_connected && upstream.is_logged_in
            ? 'connected'
            : upstream.is_logged_in
              ? 'reconnecting'
              : 'disconnected';
        phoneNumber = upstream.jid?.split('@')[0] || (upstream.is_logged_in ? phoneNumber : null);
        if (status === 'connected') {
          lastError = null;
          await patchIfUnchanged({
            status,
            phone_number: phoneNumber,
            qr_code: null,
            last_error: null,
          });
        } else if (account.qr_code) {
          try {
            accountReadStep = 'qr_image';
            const image = await gowaBinary(gowaOriginPath(account.qr_code));
            qrCode = `data:${image.headers.get('content-type') || 'image/png'};base64,${Buffer.from(await image.arrayBuffer()).toString('base64')}`;
            status = 'qr';
          } catch (error) {
            if (!(error instanceof GowaError && error.statusCode === 404)) throw error;
            status = 'qr_expired';
            lastError = 'QR code expired. Request a new code to continue pairing.';
            await patchIfUnchanged({ status, qr_code: null, last_error: lastError });
          }
        } else {
          const expiredQr =
            status === 'disconnected' && account.status === 'qr_expired' && !upstream.is_logged_in;
          if (expiredQr) {
            status = 'qr_expired';
            lastError = 'QR code expired. Request a new code to continue pairing.';
          } else {
            lastError = null;
          }
          await patchIfUnchanged({
            status,
            phone_number: expiredQr ? null : phoneNumber,
            qr_code: null,
            last_error: lastError,
          });
        }
      } catch (error) {
        const safeFailure = whatsappGatewayFailure(error, accountReadStep);
        if (!(error instanceof GowaError && error.statusCode === 404)) {
          if (account.status !== 'error' || account.last_error !== safeFailure) {
            req.log.warn(
              {
                accountReadStep,
                upstreamStatus: error instanceof GowaError ? error.statusCode : undefined,
                upstreamCode: error instanceof GowaError ? error.upstreamCode : undefined,
              },
              'WhatsApp account refresh failed'
            );
          }
          if (account.qr_code) {
            try {
              // A temporary status endpoint failure should not hide a QR that
              // GoWA can still serve for pairing.
              const image = await gowaBinary(gowaOriginPath(account.qr_code));
              qrCode = `data:${image.headers.get('content-type') || 'image/png'};base64,${Buffer.from(await image.arrayBuffer()).toString('base64')}`;
              status = 'qr';
              phoneNumber = null;
              lastError = null;
              await patchIfUnchanged({ status, phone_number: null, last_error: null });
            } catch (qrError) {
              if (qrError instanceof GowaError && qrError.statusCode === 404) {
                status = 'qr_expired';
                await patchIfUnchanged({
                  status,
                  qr_code: null,
                  last_error: 'QR code expired. Request a new code to continue pairing.',
                });
                lastError = 'QR code expired. Request a new code to continue pairing.';
              } else {
                status = 'error';
                await patchIfUnchanged({
                  status,
                  last_error: whatsappGatewayFailure(qrError, accountReadStep),
                });
                lastError = whatsappGatewayFailure(qrError, accountReadStep);
              }
            }
          } else {
            if (account.status === 'qr_expired') {
              status = 'qr_expired';
              phoneNumber = null;
              lastError = 'QR code expired. Request a new code to continue pairing.';
              await patchIfUnchanged({ status, phone_number: null, last_error: lastError });
            } else {
              status = 'error';
              await patchIfUnchanged({
                status,
                last_error: safeFailure,
              });
              lastError = safeFailure;
            }
          }
        } else {
          const expiredQr = account.status === 'qr_expired';
          status = expiredQr ? 'qr_expired' : 'disconnected';
          lastError = expiredQr ? 'QR code expired. Request a new code to continue pairing.' : null;
          await patchIfUnchanged({
            status,
            qr_code: null,
            phone_number: null,
            last_error: lastError,
          });
          phoneNumber = null;
        }
      }
    }
    return {
      success: true,
      data: {
        id: account.id,
        status,
        phone_number: phoneNumber,
        qr_code: qrCode,
        last_error: lastError,
        direct_uploads: supportsDirectUploads(ctx.options.attachmentStorage),
        webhook_configured: Boolean(
          process.env.WHATSAPP_WEBHOOK_URL && process.env.WHATSAPP_WEBHOOK_SECRET
        ),
        permissions: whatsappPermissions(req.auth!),
      },
    };
  });
}

export function route4(app: FastifyInstance, _ctx: WhatsappRouteContext): void {
  app.post('/whatsapp/connect', whatsappRateLimit(5), async (req, reply) => {
    const companyId = requireCompany(req, reply);
    if (!companyId) return;
    if (!requireWhatsAppAction(req, reply, 'whatsapp.account', 'write')) return;
    const result = await app.db.transaction(async (trx) => {
      if (String(app.db.client.config.client).includes('pg')) {
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), ?)', [
          'moonwitness.whatsapp.connect',
          companyId,
        ]);
      }
      await trx('whatsapp_accounts')
        .insert({ company_id: companyId, status: 'connecting' })
        .onConflict('company_id')
        .ignore();
      const account = await WhatsappAccount.query(trx).findOne({ company_id: companyId });
      if (!account) throw new Error('WhatsApp account could not be created');
      if (account.status === 'qr' && account.qr_code && account.gateway_device_id) {
        try {
          const gatewayStatus = await gowaDeviceStatus(
            account.gateway_device_id,
            account.phone_number
          );
          if (gatewayStatus.is_connected && gatewayStatus.is_logged_in) {
            const phoneNumber = gatewayStatus.jid?.split('@')[0] || account.phone_number;
            await WhatsappAccount.query(trx)
              .where({ id: account.id, company_id: companyId })
              .patch({
                status: 'connected',
                phone_number: phoneNumber,
                qr_code: null,
                last_error: null,
              });
            await recordWhatsAppAudit(
              req,
              'whatsapp.account',
              'connect',
              account.id,
              companyId,
              trx
            );
            return {
              statusCode: 200,
              body: {
                success: true,
                data: { id: account.id, status: 'connected', phone_number: phoneNumber },
              },
            };
          }
        } catch {
          // Keep the current QR; the status endpoint will report gateway availability separately.
        }
        await recordWhatsAppAudit(req, 'whatsapp.account', 'connect', account.id, companyId, trx);
        return {
          statusCode: 202,
          body: { success: true, data: { id: account.id, status: 'qr' } },
        };
      }
      const deviceId = account.gateway_device_id || `moonwitness-company-${companyId}`;
      await WhatsappAccount.query(trx).where({ id: account.id, company_id: companyId }).patch({
        gateway_device_id: deviceId,
        status: 'connecting',
        last_error: null,
        write_date: new Date().toISOString(),
      });
      let pairingStep = 'device_lookup';
      try {
        let createDevice = false;
        try {
          await gowaRequest(`/devices/${encodeURIComponent(deviceId)}`);
        } catch (error) {
          if (!(error instanceof GowaError)) throw error;
          if (error.statusCode === 404) {
            createDevice = true;
          } else if (error.statusCode === 500) {
            // Some GoWA v9.6 deployments return 500 ("device not found") instead of
            // the documented 404 for a missing device. Consult the authoritative list
            // before deciding to create so an existing device is never duplicated.
            pairingStep = 'device_list';
            const listed = await gowaRequest<
              | { device_id?: string; id?: string }[]
              | { code?: string; results?: { device_id?: string; id?: string }[] | null }
            >('/devices');
            const devices = Array.isArray(listed)
              ? listed
              : listed.code === 'SUCCESS' && listed.results === null
                ? []
                : Array.isArray(listed.results)
                  ? listed.results
                  : null;
            if (!devices) throw error;
            createDevice = !devices.some((device) => (device.device_id ?? device.id) === deviceId);
          } else {
            throw error;
          }
        }
        if (createDevice) {
          pairingStep = 'device_create';
          await gowaRequest('/devices', {
            method: 'POST',
            contentType: 'application/json',
            body: JSON.stringify({
              device_id: deviceId,
              display_name: `Moonwitness company ${companyId}`,
            }),
          });
        }
        const webhookOrigin = process.env.WHATSAPP_WEBHOOK_URL;
        const webhookSecret = process.env.WHATSAPP_WEBHOOK_SECRET;
        if (Boolean(webhookOrigin) !== Boolean(webhookSecret))
          throw new Error('GoWA webhook URL and secret must be configured together');
        if (webhookOrigin && webhookSecret) {
          pairingStep = 'webhook_configure';
          const origin = new URL(webhookOrigin);
          if (
            webhookSecret.length < 32 ||
            !['http:', 'https:'].includes(origin.protocol) ||
            origin.username ||
            origin.password ||
            origin.pathname !== '/' ||
            origin.search ||
            origin.hash ||
            (process.env.NODE_ENV === 'production' && origin.protocol !== 'https:')
          )
            throw new Error('Invalid GoWA webhook configuration');
          const callback = new URL(
            `/whatsapp/gowa/webhook/${encodeURIComponent(deviceId)}`,
            origin
          );
          await gowaRequest(`/devices/${encodeURIComponent(deviceId)}/webhook`, {
            method: 'PATCH',
            contentType: 'application/json',
            body: JSON.stringify({
              webhook_url: callback.toString(),
              webhook_secret: webhookSecret,
              webhook_events:
                'message,message.ack,message.edited,message.revoked,message.deleted,group.participants',
            }),
          });
        }
        pairingStep = 'device_status';
        const gatewayStatus = await gowaDeviceStatus(deviceId, account.phone_number);
        if (gatewayStatus.is_connected && gatewayStatus.is_logged_in) {
          const phoneNumber = gatewayStatus.jid?.split('@')[0] || account.phone_number;
          await WhatsappAccount.query(trx).where({ id: account.id, company_id: companyId }).patch({
            status: 'connected',
            phone_number: phoneNumber,
            qr_code: null,
            last_error: null,
            write_date: new Date().toISOString(),
          });
          return {
            statusCode: 200,
            body: {
              success: true,
              data: { id: account.id, status: 'connected', phone_number: phoneNumber },
            },
          };
        }
        pairingStep = 'qr_login';
        const qr = await gowaRequest<{ qr_link?: string }>(
          `/devices/${encodeURIComponent(deviceId)}/login`
        );
        pairingStep = 'qr_link_validate';
        const qrPath = typeof qr.qr_link === 'string' ? gowaOriginPath(qr.qr_link) : null;
        req.log.info(
          { qrLinkReceived: typeof qr.qr_link === 'string', qrPathAccepted: Boolean(qrPath) },
          'WhatsApp pairing QR response received'
        );
        await WhatsappAccount.query(trx)
          .where({ id: account.id, company_id: companyId })
          .patch({
            status: qrPath ? 'qr' : 'connecting',
            qr_code: qrPath,
            last_error: null,
            write_date: new Date().toISOString(),
          });
        await recordWhatsAppAudit(req, 'whatsapp.account', 'connect', account.id, companyId, trx);
        return {
          statusCode: 202,
          body: { success: true, data: { id: account.id, status: qrPath ? 'qr' : 'connecting' } },
        };
      } catch (error) {
        const upstreamStatus = error instanceof GowaError ? error.statusCode : undefined;
        const upstreamCode = error instanceof GowaError ? error.upstreamCode : undefined;
        const safeFailure = whatsappGatewayFailure(error, pairingStep);
        req.log.warn(
          {
            pairingStep,
            upstreamStatus,
            upstreamCode,
          },
          'WhatsApp pairing failed'
        );
        await WhatsappAccount.query(trx).where({ id: account.id, company_id: companyId }).patch({
          status: 'error',
          last_error: safeFailure,
        });
        await recordWhatsAppAudit(
          req,
          'whatsapp.account',
          'connect_failed',
          account.id,
          companyId,
          trx
        );
        return {
          statusCode: 502,
          body: { success: false, error: safeFailure },
        };
      }
    });
    return reply.code(result.statusCode).send(result.body);
  });
}

export function route5(app: FastifyInstance, _ctx: WhatsappRouteContext): void {
  app.post('/whatsapp/disconnect', whatsappRateLimit(5), async (req, reply) => {
    const companyId = requireCompany(req, reply);
    if (!companyId) return;
    if (!requireWhatsAppAction(req, reply, 'whatsapp.account', 'write')) return;
    const account = await WhatsappAccount.query().findOne({ company_id: companyId });
    if (account?.gateway_device_id) {
      try {
        await gowaRequest(`/devices/${encodeURIComponent(account.gateway_device_id)}/logout`, {
          method: 'POST',
        });
      } catch (error) {
        if (!(error instanceof GowaError && error.statusCode === 404)) throw error;
      }
    }
    await WhatsappAccount.query().where({ company_id: companyId }).patch({
      status: 'disconnected',
      qr_code: null,
      phone_number: null,
      last_error: null,
      write_date: new Date().toISOString(),
    });
    if (account)
      await recordWhatsAppAudit(req, 'whatsapp.account', 'disconnect', account.id, companyId);
    return { success: true, data: { status: 'disconnected' } };
  });
}

export function route7(app: FastifyInstance, _ctx: WhatsappRouteContext): void {
  app.get('/whatsapp/agents', async (req, reply) => {
    const companyId = requireCompany(req, reply);
    if (!companyId) return;
    const members = await app
      .db('company_memberships as company_member')
      .join('users as agent', 'agent.id', 'company_member.user_id')
      .leftJoin(
        'organization_memberships as organization_member',
        function joinOrganizationMember() {
          this.on('organization_member.company_id', '=', 'company_member.company_id').andOn(
            'organization_member.user_id',
            '=',
            'company_member.user_id'
          );
        }
      )
      .leftJoin('organization_teams as team', function joinTeam() {
        this.on('team.id', '=', 'organization_member.team_id').andOn(
          'team.company_id',
          '=',
          'company_member.company_id'
        );
      })
      .select('agent.id', 'agent.login', 'team.id as team_id', 'team.name as team_name')
      .where('company_member.company_id', companyId)
      .whereNot('agent.role', 'system')
      .orderBy('agent.login', 'asc');
    const teams = await app
      .db('organization_teams')
      .select('id', 'name')
      .where({ company_id: companyId })
      .orderBy('name', 'asc');
    return {
      success: true,
      data: {
        members: members.map((member) => ({
          id: Number(member.id),
          login: member.login,
          team_id: member.team_id === null ? null : Number(member.team_id),
          team_name: member.team_name ?? null,
        })),
        teams: teams.map((team) => ({ id: Number(team.id), name: team.name })),
      },
    };
  });
}
