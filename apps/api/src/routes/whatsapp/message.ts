/**
 * Message-level operations: sending, labels on conversations and messages, reactions, edits,* revoke, forward, retry, and the conversation message list.
 *
 * 10 route handlers, moved verbatim from whatsapp.routes.ts.
 * Registration order lives in index.ts; do not reorder or rename the exports.
 */
import type { FastifyInstance } from 'fastify';

// >>> managed imports (scripts/.emit-whatsapp-imports.mjs)
import {
  WhatsappAccount,
  WhatsappConversation,
  WhatsappMessage,
  WhatsappUploadTicket,
} from '../../whatsapp/models.js';
import { gowaRequest } from '../../whatsapp/gowa-client.js';
import { mediaType, mimeMatchesSignature, safeMime, sniffMime } from '../../whatsapp/media.js';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { MAX_ATTACHMENT_BYTES, isRecord } from '@moonwitness/types';
import { OutboxEvent } from '@moonwitness/jobs';
import { MalwareScannerUnavailableError } from '../../whatsapp/clamav-scanner.js';
import { WHATSAPP_SEND_EVENT } from '../../whatsapp/outbox-consumer.js';
import { recordWhatsAppMediaTransfer } from '../../observability/metrics.js';
import { requireCompany } from '../../http/guards.js';
import { readPagination } from '../../http/query.js';
import { whatsappLogErrorContext } from '../../whatsapp/log-redaction.js';
import {
  parseOutgoingUpload,
  readStoredAttachmentBounded,
  reconcileAmbiguousOutboundMessage,
} from './shared.js';
import {
  GOWA_MEDIA_TYPES,
  WHATSAPP_REACTION_EMOJIS,
  classifyGoWaMessageType,
  id,
  mediaDefaultMime,
  normalizedReactions,
  providerReplyId,
  providerTimestamp,
  recordWhatsAppAudit,
  requireWhatsAppAction,
  supportsDirectUploads,
  whatsappRateLimit,
} from './helpers.js';
import {
  MediaScanInfectedError,
  MediaStorageError,
  MediaTooLargeError,
  UploadTicketConsumedError,
} from './state.js';
import type { OutgoingUpload, Params, WhatsAppReaction, WhatsappRouteContext } from './types.js';
// <<< managed imports

export function route6(app: FastifyInstance, _ctx: WhatsappRouteContext): void {
  app.get('/whatsapp/labels', async (req, reply) => {
    const companyId = requireCompany(req, reply);
    if (!companyId) return;
    const data = await app
      .db('whatsapp_labels')
      .select('id', 'name', 'color')
      .where({ company_id: companyId })
      .orderBy('name', 'asc')
      .orderBy('id', 'asc');
    return { success: true, data };
  });
}

export function route10(app: FastifyInstance, _ctx: WhatsappRouteContext): void {
  app.post<{ Body: unknown }>('/whatsapp/labels', whatsappRateLimit(30), async (req, reply) => {
    const companyId = requireCompany(req, reply);
    if (!companyId) return;
    if (!requireWhatsAppAction(req, reply, 'whatsapp.conversation', 'write')) return;
    const body = isRecord(req.body) ? req.body : null;
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const color = typeof body?.color === 'string' ? body.color : '#f1d340';
    if (
      !body ||
      Object.keys(body).some((key) => !['name', 'color'].includes(key)) ||
      name.length < 1 ||
      name.length > 40 ||
      !/^#[0-9a-f]{6}$/iu.test(color)
    )
      return reply.code(400).send({ success: false, error: 'Invalid label name or color' });
    const normalizedName = name.toLocaleLowerCase();
    const inserted = await app
      .db('whatsapp_labels')
      .insert({
        company_id: companyId,
        name,
        normalized_name: normalizedName,
        color: color.toLowerCase(),
      })
      .onConflict(['company_id', 'normalized_name'])
      .ignore()
      .returning(['id', 'name', 'color']);
    const label = inserted[0];
    if (!label) return reply.code(409).send({ success: false, error: 'Label already exists' });
    await recordWhatsAppAudit(req, 'whatsapp.label', 'create', Number(label.id), companyId);
    return reply.code(201).send({ success: true, data: label });
  });
}

export function route11(app: FastifyInstance, _ctx: WhatsappRouteContext): void {
  app.delete<{ Params: Params }>('/whatsapp/labels/:id', async (req, reply) => {
    const companyId = requireCompany(req, reply);
    if (!companyId) return;
    if (!requireWhatsAppAction(req, reply, 'whatsapp.conversation', 'write')) return;
    const labelId = id(req.params.id);
    if (!labelId) return reply.code(400).send({ success: false, error: 'Invalid label ID' });
    const label = await app
      .db('whatsapp_labels')
      .where({ id: labelId, company_id: companyId })
      .first();
    if (!label) return reply.code(404).send({ success: false, error: 'Label not found' });
    await app.db.transaction(async (trx) => {
      await trx('whatsapp_conversation_labels')
        .where({ company_id: companyId, label_id: labelId })
        .delete();
      await trx('whatsapp_labels').where({ id: labelId, company_id: companyId }).delete();
      await recordWhatsAppAudit(req, 'whatsapp.label', 'delete', labelId, companyId, trx);
    });
    return { success: true, data: { id: labelId } };
  });
}

export function route32(app: FastifyInstance, ctx: WhatsappRouteContext): void {
  app.get<{
    Params: Params;
    Querystring: { limit?: string; offset?: string };
  }>('/whatsapp/conversations/:id/messages', async (req, reply) => {
    const companyId = requireCompany(req, reply);
    if (!companyId) return;
    const conversationId = id(req.params.id);
    if (!conversationId)
      return reply.code(400).send({ success: false, error: 'Invalid conversation ID' });
    const conversation = await WhatsappConversation.query().findOne({
      id: conversationId,
      company_id: companyId,
    });
    if (!conversation)
      return reply.code(404).send({ success: false, error: 'Conversation not found' });
    const page = readPagination(req, reply, {
      defaultLimit: 50,
      maxLimit: 100,
      maxOffset: 5_000,
    });
    if (!page) return reply;
    const { limit, offset } = page;
    const account = await WhatsappAccount.query().findOne({ company_id: companyId });
    if (!account?.gateway_device_id) return { success: true, data: [] };
    const latestCached = (await app
      .db('whatsapp_messages')
      .where({ conversation_id: conversationId, company_id: companyId })
      .max({ latest: 'create_date' })
      .first()) as { latest?: string | null } | undefined;
    const latestCachedAt = latestCached?.latest ? Date.parse(String(latestCached.latest)) : NaN;
    const incrementalStart =
      offset === 0 && Number.isFinite(latestCachedAt)
        ? `&start_time=${encodeURIComponent(new Date(latestCachedAt - 10 * 60_000).toISOString())}`
        : '';
    const providerLimit = offset === 0 ? Math.max(100, limit) : limit;
    const upstream = await gowaRequest<{ data?: Array<Record<string, unknown>> }>(
      `/chat/${encodeURIComponent(conversation.jid)}/messages?limit=${providerLimit}&offset=${offset}${incrementalStart}`,
      { deviceId: account.gateway_device_id }
    );
    for (const item of upstream.data ?? []) {
      if (typeof item.id !== 'string' || !item.id) continue;
      const tombstone = await app
        .db('whatsapp_messages')
        .select('id')
        .where({ company_id: companyId, external_id: item.id, is_deleted: true })
        .first();
      if (tombstone) continue;
      const fromMe = item.is_from_me === true;
      const typeInfo = classifyGoWaMessageType(
        item.media_type,
        item.view_once === true || item.is_view_once === true
      );
      const messageType = typeInfo.messageType;
      const timestamp = providerTimestamp(item.timestamp);
      if (!timestamp) continue;
      const content =
        typeInfo.providerType === 'view_once'
          ? 'View-once media'
          : typeof item.content === 'string'
            ? item.content.slice(0, 8000)
            : '';
      const externalId = item.id.slice(0, 255);
      const replyToExternalId = providerReplyId(item.context_metadata);
      if (fromMe) {
        await reconcileAmbiguousOutboundMessage({
          db: app.db,
          companyId,
          conversationId,
          externalId,
          content,
          messageType,
          timestamp,
        });
      }
      const reactions = Array.isArray(item.reactions)
        ? JSON.stringify(normalizedReactions(item.reactions))
        : null;
      const importedMessage = {
        company_id: companyId,
        account_id: account.id,
        conversation_id: conversationId,
        external_id: externalId,
        direction: fromMe ? 'outbound' : 'inbound',
        message_type: messageType,
        provider_type: typeInfo.providerType,
        content,
        status: fromMe ? 'sent' : 'received',
        media_mime_type:
          !typeInfo.providerType && item.mime_type !== undefined
            ? safeMime(item.mime_type)
            : typeInfo.providerType
              ? null
              : mediaDefaultMime(messageType),
        media_scan_status:
          !typeInfo.providerType && GOWA_MEDIA_TYPES.has(messageType)
            ? 'pending'
            : 'not_applicable',
        media_file_name:
          !typeInfo.providerType && typeof item.filename === 'string'
            ? item.filename.slice(0, 255)
            : !typeInfo.providerType && typeof item.file_name === 'string'
              ? item.file_name.slice(0, 255)
              : null,
        sender_display_name:
          typeof item.sender_display_name === 'string'
            ? item.sender_display_name.trim().slice(0, 255)
            : typeof item.from_name === 'string'
              ? item.from_name.trim().slice(0, 255)
              : null,
        sender_jid:
          typeof item.sender === 'string'
            ? item.sender.slice(0, 255)
            : typeof item.sender_jid === 'string'
              ? item.sender_jid.slice(0, 255)
              : null,
        reply_to_external_id: replyToExternalId,
        reactions,
        create_date: timestamp,
      };
      const importedMessagePatch = {
        content,
        provider_type: typeInfo.providerType,
        status: fromMe ? 'sent' : 'received',
        sender_display_name:
          typeof item.sender_display_name === 'string'
            ? item.sender_display_name.trim().slice(0, 255)
            : typeof item.from_name === 'string'
              ? item.from_name.trim().slice(0, 255)
              : null,
        reply_to_external_id: replyToExternalId,
        ...(Array.isArray(item.reactions) ? { reactions } : {}),
        write_date: new Date().toISOString(),
      };
      await app
        .db('whatsapp_messages')
        .insert(importedMessage)
        .onConflict(['company_id', 'external_id'])
        .merge(importedMessagePatch);
    }
    const messages = await WhatsappMessage.query()
      .select(
        'id',
        'direction',
        'content',
        'status',
        'retryable',
        'last_error',
        'message_type',
        'provider_type',
        'media_mime_type',
        'media_file_name',
        'media_scan_status',
        'sender_jid',
        'sender_display_name',
        'reply_to_message_id',
        'reply_to_external_id',
        'is_forwarded',
        'reactions',
        'is_edited',
        'is_deleted',
        'create_date'
      )
      .where({ conversation_id: conversationId, company_id: companyId })
      .orderBy('create_date', 'desc')
      .orderBy('id', 'desc')
      .limit(limit)
      .offset(offset);
    for (const deletedMedia of await app
      .db('whatsapp_messages')
      .select('id', 'media_key', 'media_thumbnail_key')
      .where({ company_id: companyId, conversation_id: conversationId, is_deleted: true })
      .whereNotNull('media_key')) {
      try {
        if (typeof deletedMedia.media_key === 'string')
          await ctx.options.attachmentStorage.delete(deletedMedia.media_key);
        if (typeof deletedMedia.media_thumbnail_key === 'string')
          await ctx.options.attachmentStorage.delete(deletedMedia.media_thumbnail_key);
        await app
          .db('whatsapp_messages')
          .where({ id: deletedMedia.id, company_id: companyId, is_deleted: true })
          .update({
            media_key: null,
            media_thumbnail_key: null,
            write_date: new Date().toISOString(),
          });
      } catch (error) {
        req.log.warn(
          { error: whatsappLogErrorContext(error) },
          'WhatsApp deleted media cleanup retry failed'
        );
      }
    }
    const quotedInternalIds = messages
      .map((message) => Number(message.reply_to_message_id))
      .filter((value) => Number.isSafeInteger(value) && value > 0);
    const quotedExternalIds = messages
      .map((message) => message.reply_to_external_id)
      .filter((value): value is string => typeof value === 'string' && value.length > 0);
    const quotedRows =
      quotedInternalIds.length || quotedExternalIds.length
        ? await app
            .db('whatsapp_messages')
            .select(
              'id',
              'external_id',
              'direction',
              'content',
              'message_type',
              'provider_type',
              'media_file_name'
            )
            .where({ company_id: companyId, conversation_id: conversationId })
            .andWhere((query) => {
              if (quotedInternalIds.length) query.whereIn('id', quotedInternalIds);
              if (quotedExternalIds.length) {
                if (quotedInternalIds.length) query.orWhereIn('external_id', quotedExternalIds);
                else query.whereIn('external_id', quotedExternalIds);
              }
            })
        : [];
    const quoteById = new Map(quotedRows.map((row) => [String(row.id), row]));
    const quoteByExternalId = new Map(quotedRows.map((row) => [String(row.external_id), row]));
    const readCursor = (await app
      .db('whatsapp_conversation_reads')
      .select('last_read_message_id', 'last_read_at')
      .where({ company_id: companyId, conversation_id: conversationId, user_id: req.auth!.userId })
      .first()) as
      { last_read_message_id?: number | string; last_read_at?: string | Date } | undefined;
    const lastReadMessageId = Number(readCursor?.last_read_message_id);
    const lastReadAt = Date.parse(String(readCursor?.last_read_at ?? ''));
    const latestProviderMessage = (upstream.data ?? []).reduce<Record<string, unknown> | null>(
      (latest, item) => {
        const timestamp = providerTimestamp(item.timestamp);
        const latestTimestamp = providerTimestamp(latest?.timestamp);
        return timestamp &&
          (!latestTimestamp || Date.parse(timestamp) > Date.parse(latestTimestamp))
          ? item
          : latest;
      },
      null
    );
    const latestTime = providerTimestamp(latestProviderMessage?.timestamp);
    const shouldUpdateLatest =
      latestTime !== null &&
      (!conversation.last_message_at ||
        !Number.isFinite(Date.parse(conversation.last_message_at)) ||
        Date.parse(latestTime) > Date.parse(conversation.last_message_at));
    const latestProviderId =
      typeof latestProviderMessage?.id === 'string' ? latestProviderMessage.id : null;
    const latestIsTombstoned = latestProviderId
      ? Boolean(
          await app
            .db('whatsapp_messages')
            .select('id')
            .where({ company_id: companyId, external_id: latestProviderId, is_deleted: true })
            .first()
        )
      : false;
    const latestTypeInfo = classifyGoWaMessageType(
      latestProviderMessage?.media_type,
      latestProviderMessage?.view_once === true || latestProviderMessage?.is_view_once === true
    );
    const latestContent = latestIsTombstoned
      ? 'This message was deleted'
      : latestProviderMessage
        ? latestTypeInfo.providerType === 'view_once'
          ? '[View-once media]'
          : typeof latestProviderMessage.content === 'string' && latestProviderMessage.content
            ? latestProviderMessage.content.slice(0, 2000)
            : `[${latestTypeInfo.providerType ?? String(latestProviderMessage.media_type ?? 'message')}]`
        : null;
    if (offset === 0) {
      await WhatsappConversation.query()
        .where({ id: conversationId, company_id: companyId })
        .patch({
          ...(shouldUpdateLatest && latestContent !== null ? { last_message: latestContent } : {}),
          ...(shouldUpdateLatest && latestTime !== null ? { last_message_at: latestTime } : {}),
          write_date: new Date().toISOString(),
        });
    }
    return {
      success: true,
      data: messages.map((message) => {
        const quoted =
          (message.reply_to_message_id != null
            ? quoteById.get(String(message.reply_to_message_id))
            : undefined) ??
          (message.reply_to_external_id
            ? quoteByExternalId.get(String(message.reply_to_external_id))
            : undefined);
        const messageAt = Date.parse(String(message.create_date));
        const afterReadCursor =
          !Number.isFinite(lastReadAt) ||
          messageAt > lastReadAt ||
          (messageAt === lastReadAt && Number(message.id) > lastReadMessageId);
        const {
          reply_to_external_id: _replyToExternalId,
          reactions: storedReactions,
          ...publicMessage
        } = message;
        return {
          ...publicMessage,
          reactions: normalizedReactions(storedReactions),
          is_last_read: Number.isFinite(lastReadAt) && Number(message.id) === lastReadMessageId,
          is_unread: message.direction === 'inbound' && afterReadCursor,
          reply_to: quoted
            ? {
                id: quoted.id,
                direction: quoted.direction,
                content: quoted.content,
                message_type: quoted.message_type,
                provider_type: quoted.provider_type,
                media_file_name: quoted.media_file_name,
              }
            : message.reply_to_message_id || message.reply_to_external_id
              ? { unavailable: true }
              : null,
        };
      }),
    };
  });
}

export function route33(app: FastifyInstance, _ctx: WhatsappRouteContext): void {
  app.post<{ Params: Params }>(
    '/whatsapp/messages/:id/reaction',
    whatsappRateLimit(20),
    async (req, reply) => {
      const companyId = requireCompany(req, reply);
      if (!companyId) return;
      if (!requireWhatsAppAction(req, reply, 'whatsapp.message', 'create')) return;
      const messageId = id(req.params.id);
      const body = isRecord(req.body) ? req.body : null;
      if (
        !messageId ||
        !body ||
        Object.keys(body).some((key) => key !== 'emoji') ||
        typeof body.emoji !== 'string' ||
        !WHATSAPP_REACTION_EMOJIS.includes(body.emoji as (typeof WHATSAPP_REACTION_EMOJIS)[number])
      ) {
        return reply.code(400).send({ success: false, error: 'Choose a supported reaction emoji' });
      }
      const message = await WhatsappMessage.query().findOne({
        id: messageId,
        company_id: companyId,
      });
      if (!message) return reply.code(404).send({ success: false, error: 'Message not found' });
      if (
        !message.external_id ||
        message.provider_type ||
        message.external_id.startsWith('pending:') ||
        message.external_id.startsWith('gowa-') ||
        !['received', 'sent', 'delivered', 'read'].includes(message.status)
      ) {
        return reply
          .code(409)
          .send({ success: false, error: 'Message is not available for reactions' });
      }
      const [conversation, account] = await Promise.all([
        WhatsappConversation.query().findOne({
          id: message.conversation_id,
          company_id: companyId,
        }),
        WhatsappAccount.query().findOne({ company_id: companyId }),
      ]);
      if (!conversation)
        return reply.code(404).send({ success: false, error: 'Conversation not found' });
      if (!account?.gateway_device_id || account.status !== 'connected')
        return reply.code(409).send({ success: false, error: 'WhatsApp account is not connected' });
      try {
        await gowaRequest(`/message/${encodeURIComponent(message.external_id)}/reaction`, {
          method: 'POST',
          deviceId: account.gateway_device_id,
          contentType: 'application/json',
          body: JSON.stringify({ phone: conversation.jid, emoji: body.emoji }),
        });
      } catch (error) {
        req.log.error(
          { error: whatsappLogErrorContext(error) },
          'WhatsApp reaction request failed'
        );
        return reply.code(502).send({ success: false, error: 'Could not send reaction' });
      }
      const reactions = normalizedReactions(message.reactions);
      const ownReaction: WhatsAppReaction = {
        emoji: body.emoji,
        sender_jid: account.phone_number
          ? `${account.phone_number.replace(/\D/gu, '')}@s.whatsapp.net`
          : null,
        is_from_me: true,
        timestamp: new Date().toISOString(),
      };
      const ownReactionIndex = reactions.findIndex((reaction) => reaction.is_from_me);
      if (ownReactionIndex >= 0) reactions[ownReactionIndex] = ownReaction;
      else reactions.push(ownReaction);
      await WhatsappMessage.query()
        .where({ id: messageId, company_id: companyId })
        .patch({
          reactions: JSON.stringify(reactions),
          write_date: new Date().toISOString(),
        });
      await recordWhatsAppAudit(req, 'whatsapp.message', 'react', messageId, companyId);
      return reply.send({ success: true, data: { reactions } });
    }
  );
}

export function route34(app: FastifyInstance, _ctx: WhatsappRouteContext): void {
  app.post<{ Params: Params }>(
    '/whatsapp/messages/:id/edit',
    whatsappRateLimit(10),
    async (req, reply) => {
      const companyId = requireCompany(req, reply);
      if (!companyId) return;
      if (!requireWhatsAppAction(req, reply, 'whatsapp.message', 'write')) return;
      const messageId = id(req.params.id);
      const body = isRecord(req.body) ? req.body : null;
      const content = typeof body?.content === 'string' ? body.content.trim() : '';
      if (
        !messageId ||
        !body ||
        Object.keys(body).some((key) => key !== 'content') ||
        !content ||
        content.length > 8000
      )
        return reply.code(400).send({
          success: false,
          error: 'Message text is required and must be at most 8000 characters',
        });
      const message = await WhatsappMessage.query().findOne({
        id: messageId,
        company_id: companyId,
      });
      if (!message) return reply.code(404).send({ success: false, error: 'Message not found' });
      const messageAge = Date.now() - Date.parse(String(message.create_date));
      if (
        message.direction !== 'outbound' ||
        message.message_type !== 'text' ||
        message.provider_type ||
        message.is_deleted ||
        !message.external_id ||
        /^(pending:|gowa-)/u.test(message.external_id) ||
        !['sent', 'delivered', 'read'].includes(message.status) ||
        !Number.isFinite(messageAge) ||
        messageAge < 0 ||
        messageAge > 15 * 60_000
      )
        return reply
          .code(409)
          .send({ success: false, error: 'Only your recent sent text messages can be edited' });
      const [conversation, account] = await Promise.all([
        WhatsappConversation.query().findOne({
          id: message.conversation_id,
          company_id: companyId,
        }),
        WhatsappAccount.query().findOne({ company_id: companyId }),
      ]);
      if (!conversation)
        return reply.code(404).send({ success: false, error: 'Conversation not found' });
      if (!account?.gateway_device_id || account.status !== 'connected')
        return reply.code(409).send({ success: false, error: 'WhatsApp account is not connected' });
      try {
        await gowaRequest(`/message/${encodeURIComponent(message.external_id)}/update`, {
          method: 'POST',
          deviceId: account.gateway_device_id,
          contentType: 'application/json',
          body: JSON.stringify({ phone: conversation.jid, message: content }),
        });
      } catch (error) {
        req.log.error({ error: whatsappLogErrorContext(error) }, 'WhatsApp message edit failed');
        return reply.code(502).send({ success: false, error: 'Could not edit message' });
      }
      await WhatsappMessage.query().where({ id: messageId, company_id: companyId }).patch({
        content,
        is_edited: true,
        write_date: new Date().toISOString(),
      });
      await app
        .db('whatsapp_conversations')
        .where({ id: conversation.id, company_id: companyId, last_message: message.content })
        .update({ last_message: content, write_date: new Date().toISOString() });
      await recordWhatsAppAudit(req, 'whatsapp.message', 'edit', messageId, companyId);
      return reply.send({ success: true, data: { id: messageId, content, is_edited: true } });
    }
  );
}

export function route35(app: FastifyInstance, ctx: WhatsappRouteContext): void {
  app.post<{ Params: Params }>(
    '/whatsapp/messages/:id/revoke',
    whatsappRateLimit(5),
    async (req, reply) => {
      const companyId = requireCompany(req, reply);
      if (!companyId) return;
      if (!requireWhatsAppAction(req, reply, 'whatsapp.message', 'write')) return;
      const messageId = id(req.params.id);
      if (!messageId) return reply.code(400).send({ success: false, error: 'Invalid message ID' });
      const message = await WhatsappMessage.query().findOne({
        id: messageId,
        company_id: companyId,
      });
      if (!message) return reply.code(404).send({ success: false, error: 'Message not found' });
      if (
        message.direction !== 'outbound' ||
        message.provider_type ||
        message.is_deleted ||
        !message.external_id ||
        /^(pending:|gowa-)/u.test(message.external_id) ||
        !['sent', 'delivered', 'read'].includes(message.status)
      )
        return reply
          .code(409)
          .send({ success: false, error: 'Only your sent messages can be deleted for everyone' });
      const [conversation, account] = await Promise.all([
        WhatsappConversation.query().findOne({
          id: message.conversation_id,
          company_id: companyId,
        }),
        WhatsappAccount.query().findOne({ company_id: companyId }),
      ]);
      if (!conversation)
        return reply.code(404).send({ success: false, error: 'Conversation not found' });
      if (!account?.gateway_device_id || account.status !== 'connected')
        return reply.code(409).send({ success: false, error: 'WhatsApp account is not connected' });
      try {
        await gowaRequest(`/message/${encodeURIComponent(message.external_id)}/revoke`, {
          method: 'POST',
          deviceId: account.gateway_device_id,
          contentType: 'application/json',
          body: JSON.stringify({ phone: conversation.jid }),
        });
      } catch (error) {
        req.log.error({ error: whatsappLogErrorContext(error) }, 'WhatsApp message revoke failed');
        return reply
          .code(502)
          .send({ success: false, error: 'Could not delete message for everyone' });
      }
      await WhatsappMessage.query().where({ id: messageId, company_id: companyId }).patch({
        is_deleted: true,
        content: 'This message was deleted',
        media_mime_type: null,
        media_file_name: null,
        reactions: '[]',
        write_date: new Date().toISOString(),
      });
      if (message.media_key)
        await Promise.all(
          [message.media_key, message.media_thumbnail_key]
            .filter((key): key is string => Boolean(key))
            .map((key) => ctx.options.attachmentStorage.delete(key))
        )
          .then(async () => {
            await WhatsappMessage.query()
              .where({ id: messageId, company_id: companyId, is_deleted: true })
              .patch({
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
      await app
        .db('whatsapp_conversations')
        .where({ id: conversation.id, company_id: companyId })
        .whereIn('last_message', [
          ...new Set(
            [message.content, message.media_file_name, `[${message.message_type}]`].filter(
              (value): value is string => Boolean(value)
            )
          ),
        ])
        .update({ last_message: 'This message was deleted', write_date: new Date().toISOString() });
      await recordWhatsAppAudit(req, 'whatsapp.message', 'revoke', messageId, companyId);
      return reply.send({ success: true, data: { id: messageId, is_deleted: true } });
    }
  );
}

export function route38(app: FastifyInstance, ctx: WhatsappRouteContext): void {
  app.post<{ Params: Params; Body: unknown }>(
    '/whatsapp/conversations/:id/messages',
    { bodyLimit: MAX_ATTACHMENT_BYTES + 64 * 1024, ...whatsappRateLimit(20) },
    async (req, reply) => {
      const companyId = requireCompany(req, reply);
      if (!companyId) return;
      if (!requireWhatsAppAction(req, reply, 'whatsapp.message', 'create')) return;
      const conversationId = id(req.params.id);
      let upload: OutgoingUpload;
      try {
        if (!ctx.attachmentScanner) throw new MalwareScannerUnavailableError();
        upload = await parseOutgoingUpload(
          req,
          ctx.options.attachmentStorage,
          ctx.attachmentScanner,
          ['mentions']
        );
      } catch (error) {
        if (error instanceof MediaScanInfectedError)
          return reply
            .code(422)
            .send({ success: false, error: 'Attachment blocked by malware scan' });
        if (error instanceof MalwareScannerUnavailableError)
          return reply.code(503).send({
            success: false,
            error: 'Attachment malware scanning is temporarily unavailable',
          });
        const status =
          isRecord(error) && typeof error.statusCode === 'number' ? error.statusCode : 400;
        return reply.code(status).send({
          success: false,
          error:
            status >= 500
              ? 'Media storage is unavailable. Try again.'
              : error instanceof Error
                ? error.message
                : 'Invalid media upload',
        });
      }
      let directUploadTicketId: number | null = null;
      let directUploadSourceKey: string | null = null;
      let directUploadBytes: Buffer | null = null;
      const uploadTicketId = upload.fields.upload_ticket_id
        ? Number(upload.fields.upload_ticket_id)
        : null;
      if (uploadTicketId !== null) {
        const ticket = await WhatsappUploadTicket.query().findOne({
          id: uploadTicketId,
          company_id: companyId,
          conversation_id: conversationId,
          user_id: req.auth!.userId,
        });
        if (!ticket)
          return reply.code(404).send({ success: false, error: 'Upload ticket not found' });
        const expired = new Date(String(ticket.expires_at)).getTime() <= Date.now();
        if (expired && !ticket.consumed_message_id) {
          await ctx.options.attachmentStorage.delete(ticket.storage_key).catch(() => undefined);
          await WhatsappUploadTicket.query().deleteById(ticket.id);
          return reply.code(410).send({ success: false, error: 'Upload ticket expired' });
        }
        if (!supportsDirectUploads(ctx.options.attachmentStorage))
          return reply
            .code(409)
            .send({ success: false, error: 'Direct uploads require S3 storage' });
        try {
          const metadata = await ctx.options.attachmentStorage.head(ticket.storage_key);
          if (
            !metadata ||
            metadata.sizeBytes !== ticket.size_bytes ||
            metadata.sizeBytes < 1 ||
            metadata.sizeBytes > MAX_ATTACHMENT_BYTES ||
            metadata.contentType !== ticket.content_type
          ) {
            await ctx.options.attachmentStorage.delete(ticket.storage_key).catch(() => undefined);
            await WhatsappUploadTicket.query().deleteById(ticket.id);
            return reply
              .code(422)
              .send({ success: false, error: 'Uploaded media did not match its ticket' });
          }
          const bytes = await readStoredAttachmentBounded(
            ctx.options.attachmentStorage,
            ticket.storage_key,
            MAX_ATTACHMENT_BYTES
          );
          if (!bytes || bytes.byteLength !== ticket.size_bytes) {
            await ctx.options.attachmentStorage.delete(ticket.storage_key).catch(() => undefined);
            await WhatsappUploadTicket.query().deleteById(ticket.id);
            return reply.code(422).send({ success: false, error: 'Uploaded media is incomplete' });
          }
          const detectedMime = sniffMime(bytes.subarray(0, 64 * 1024));
          if (!mimeMatchesSignature(ticket.content_type, detectedMime)) {
            await ctx.options.attachmentStorage.delete(ticket.storage_key).catch(() => undefined);
            await WhatsappUploadTicket.query().deleteById(ticket.id);
            return reply
              .code(422)
              .send({ success: false, error: 'Media type does not match its contents' });
          }
          const scanResult = await ctx.attachmentScanner!.scan(Readable.from([bytes]));
          if (scanResult.status === 'infected') {
            await ctx.options.attachmentStorage.delete(ticket.storage_key).catch(() => undefined);
            await WhatsappUploadTicket.query().deleteById(ticket.id);
            return reply
              .code(422)
              .send({ success: false, error: 'Attachment blocked by malware scan' });
          }
          upload = {
            fields: Object.fromEntries(
              Object.entries(upload.fields).filter(([field]) => field !== 'upload_ticket_id')
            ),
            mediaKey: ticket.storage_key,
            mediaMime:
              ticket.content_type === 'application/octet-stream' && detectedMime
                ? detectedMime
                : ticket.content_type,
            mediaFileName: ticket.file_name,
            mediaDigest: createHash('sha256').update(bytes).digest('hex'),
            mediaSizeBytes: ticket.size_bytes,
          };
          directUploadTicketId = ticket.id;
          directUploadSourceKey = ticket.storage_key;
          directUploadBytes = bytes;
        } catch (error) {
          if (error instanceof MediaTooLargeError) {
            await ctx.options.attachmentStorage.delete(ticket.storage_key).catch(() => undefined);
            await WhatsappUploadTicket.query().deleteById(ticket.id);
            return reply
              .code(413)
              .send({ success: false, error: 'Media exceeds the 10 MiB limit' });
          }
          if (error instanceof MalwareScannerUnavailableError)
            return reply.code(503).send({
              success: false,
              error: 'Attachment malware scanning is temporarily unavailable',
            });
          req.log.error(
            { error: whatsappLogErrorContext(error) },
            'WhatsApp direct upload check failed'
          );
          return reply.code(503).send({ success: false, error: 'Could not verify uploaded media' });
        }
      }
      const body = {
        ...upload.fields,
        content: upload.fields.content ?? '',
        mentions: upload.fields.mentions ?? '[]',
        ...(upload.fields.reply_to_message_id
          ? { reply_to_message_id: Number(upload.fields.reply_to_message_id) }
          : {}),
      };
      if (
        !conversationId ||
        typeof body.content !== 'string' ||
        body.content.length > 8000 ||
        (body.reply_to_message_id !== undefined &&
          (!Number.isSafeInteger(Number(body.reply_to_message_id)) ||
            Number(body.reply_to_message_id) < 1))
      ) {
        if (upload.mediaKey && !directUploadTicketId)
          await ctx.options.attachmentStorage.delete(upload.mediaKey).catch(() => undefined);
        return reply.code(400).send({ success: false, error: 'Invalid message payload' });
      }
      let mentions: string[];
      try {
        const parsed: unknown = JSON.parse(String(body.mentions));
        if (
          !Array.isArray(parsed) ||
          parsed.length > 100 ||
          parsed.some(
            (mention) =>
              typeof mention !== 'string' ||
              (mention !== '@everyone' && !/^\d{7,15}$/u.test(mention))
          )
        )
          throw new Error('invalid mention list');
        mentions = [...new Set(parsed as string[])];
      } catch {
        if (upload.mediaKey && !directUploadTicketId)
          await ctx.options.attachmentStorage.delete(upload.mediaKey).catch(() => undefined);
        return reply.code(400).send({ success: false, error: 'Invalid group mentions' });
      }
      const idempotencyKey = req.headers['idempotency-key'];
      if (
        typeof idempotencyKey !== 'string' ||
        idempotencyKey.length < 8 ||
        idempotencyKey.length > 128 ||
        !/^[A-Za-z0-9._:-]+$/u.test(idempotencyKey)
      ) {
        if (upload.mediaKey && !directUploadTicketId)
          await ctx.options.attachmentStorage.delete(upload.mediaKey).catch(() => undefined);
        return reply
          .code(400)
          .send({ success: false, error: 'A valid Idempotency-Key is required' });
      }
      const conversation = await WhatsappConversation.query().findOne({
        id: conversationId,
        company_id: companyId,
      });
      if (!conversation) {
        if (upload.mediaKey && !directUploadTicketId)
          await ctx.options.attachmentStorage.delete(upload.mediaKey).catch(() => undefined);
        return reply.code(404).send({ success: false, error: 'Conversation not found' });
      }
      if (mentions.length) {
        const allowedPhones = new Set<string>();
        const snapshotAt = Date.parse(String(conversation.group_metadata_synced_at ?? ''));
        const snapshotAgeMs = Date.now() - snapshotAt;
        const participantSnapshotFresh =
          Number.isFinite(snapshotAt) && snapshotAgeMs >= 0 && snapshotAgeMs <= 5 * 60_000;
        if (
          conversation.is_group &&
          participantSnapshotFresh &&
          typeof conversation.group_participants_json === 'string'
        ) {
          try {
            const participants: unknown = JSON.parse(conversation.group_participants_json);
            if (Array.isArray(participants)) {
              for (const participant of participants) {
                if (!isRecord(participant)) continue;
                for (const candidate of [participant.jid, participant.phone_number]) {
                  if (
                    typeof candidate === 'string' &&
                    /^(\+?\d{7,15})@s\.whatsapp\.net$/u.test(candidate)
                  )
                    allowedPhones.add(candidate.replace(/\D/gu, ''));
                  else if (typeof candidate === 'string' && /^\+?\d{7,15}$/u.test(candidate))
                    allowedPhones.add(candidate.replace(/\D/gu, ''));
                }
              }
            }
          } catch {
            // A malformed participant snapshot cannot authorize a mention.
          }
        }
        const validTargets =
          conversation.is_group &&
          participantSnapshotFresh &&
          (mentions.includes('@everyone')
            ? mentions.length === 1 && Number(conversation.group_participant_count ?? 0) > 0
            : mentions.every((mention) => allowedPhones.has(mention)));
        const messageType = upload.mediaKey ? mediaType(upload.mediaMime) : 'text';
        const mentionError = !conversation.is_group
          ? 'Mentions can only be used in group conversations'
          : !participantSnapshotFresh
            ? 'Refresh group details before mentioning participants'
            : !validTargets
              ? 'Select a current group participant or @everyone'
              : !['text', 'image', 'video', 'document'].includes(messageType)
                ? 'This media type does not support mentions'
                : null;
        if (mentionError) {
          if (upload.mediaKey && !directUploadTicketId)
            await ctx.options.attachmentStorage.delete(upload.mediaKey).catch(() => undefined);
          return reply.code(400).send({ success: false, error: mentionError });
        }
      }
      let quotedMessage: { id: number; external_id: string } | undefined;
      if (body.reply_to_message_id !== undefined) {
        quotedMessage = await WhatsappMessage.query().findOne({
          id: Number(body.reply_to_message_id),
          company_id: companyId,
          conversation_id: conversationId,
        });
        if (!quotedMessage) {
          if (upload.mediaKey && !directUploadTicketId)
            await ctx.options.attachmentStorage.delete(upload.mediaKey).catch(() => undefined);
          return reply.code(404).send({ success: false, error: 'Quoted message not found' });
        }
        if (!quotedMessage.external_id || quotedMessage.external_id.startsWith('pending:')) {
          if (upload.mediaKey && !directUploadTicketId)
            await ctx.options.attachmentStorage.delete(upload.mediaKey).catch(() => undefined);
          return reply.code(409).send({
            success: false,
            error: 'Quoted message is not available on WhatsApp yet',
          });
        }
      }
      const account = await WhatsappAccount.query().findOne({ company_id: companyId });
      if (!body.content.trim() && !upload.mediaKey) {
        return reply
          .code(400)
          .send({ success: false, error: 'Message must contain text or media' });
      }
      const mediaMime = upload.mediaMime;
      const fileName = upload.mediaFileName;
      const requestHash = createHash('sha256')
        .update(
          JSON.stringify({
            conversation_id: conversationId,
            content: body.content,
            reply_to_message_id: quotedMessage?.id ?? null,
            reply_to_external_id: quotedMessage?.external_id ?? null,
            mentions,
            media_mime_type: mediaMime,
            media_file_name: fileName,
          })
        )
        .update(upload.mediaDigest)
        .digest('hex');
      const existing = await WhatsappMessage.query().findOne({
        company_id: companyId,
        idempotency_key: idempotencyKey,
      });
      if (existing) {
        if (upload.mediaKey && !directUploadTicketId)
          await ctx.options.attachmentStorage.delete(upload.mediaKey).catch(() => undefined);
        if (directUploadTicketId && existing.media_key !== upload.mediaKey) {
          await ctx.options.attachmentStorage.delete(upload.mediaKey!).catch(() => undefined);
          await WhatsappUploadTicket.query().deleteById(directUploadTicketId);
        }
        if (existing.request_hash !== requestHash)
          return reply
            .code(409)
            .send({ success: false, error: 'Idempotency key was used for another message' });
        return reply.code(202).send({ success: true, data: existing });
      }
      if (!account || !account.gateway_device_id || account.status !== 'connected') {
        if (upload.mediaKey && !directUploadTicketId)
          await ctx.options.attachmentStorage.delete(upload.mediaKey).catch(() => undefined);
        return reply.code(409).send({ success: false, error: 'WhatsApp account is not connected' });
      }
      let mediaKey = upload.mediaKey;
      try {
        if (directUploadTicketId && directUploadSourceKey && mediaKey) {
          const finalMediaKey = randomUUID();
          if (!directUploadBytes)
            throw new MediaStorageError('Uploaded media is no longer available');
          await ctx.options.attachmentStorage.put(finalMediaKey, directUploadBytes);
          mediaKey = finalMediaKey;
        }
        const message = await app.db.transaction(async (trx) => {
          const inserted = await WhatsappMessage.query(trx).insertAndFetch({
            company_id: companyId,
            account_id: account.id,
            conversation_id: conversationId,
            external_id: `pending:${idempotencyKey}`.slice(0, 255),
            idempotency_key: idempotencyKey,
            request_hash: requestHash,
            direction: 'outbound',
            message_type: mediaKey ? mediaType(mediaMime) : 'text',
            content: body.content,
            status: 'queued',
            attempt_count: 0,
            retryable: false,
            media_key: mediaKey,
            media_thumbnail_key: null,
            media_mime_type: mediaKey ? mediaMime : null,
            media_size_bytes: upload.mediaSizeBytes,
            media_file_name: fileName,
            media_scan_status: mediaKey ? 'clean' : 'not_applicable',
            reply_to_message_id: quotedMessage?.id ?? null,
            reply_to_external_id: quotedMessage?.external_id ?? null,
          } as never);
          await OutboxEvent.query(trx).insert({
            event_type: WHATSAPP_SEND_EVENT,
            aggregate_model: 'whatsapp.message',
            aggregate_id: inserted.id,
            company_id: companyId,
            payload: JSON.stringify({ message_id: inserted.id, mentions }),
            status: 'pending',
            attempts: 0,
            max_attempts: 4,
            available_at: new Date().toISOString(),
          });
          await WhatsappConversation.query(trx)
            .where({ id: conversationId, company_id: companyId })
            .patch({
              last_message: (body.content as string) || (fileName ?? '[media]'),
              last_message_at: new Date().toISOString(),
            });
          await recordWhatsAppAudit(
            req,
            'whatsapp.message',
            'send_queued',
            inserted.id,
            companyId,
            trx
          );
          if (directUploadTicketId) {
            const consumed = await trx('whatsapp_upload_tickets')
              .where({
                id: directUploadTicketId,
                company_id: companyId,
                conversation_id: conversationId,
                user_id: req.auth!.userId,
              })
              .whereNull('consumed_message_id')
              .update({ consumed_message_id: inserted.id, write_date: new Date().toISOString() });
            if (consumed !== 1) throw new UploadTicketConsumedError();
          }
          return inserted;
        });
        if (upload.mediaSizeBytes !== null)
          recordWhatsAppMediaTransfer('outbound', upload.mediaSizeBytes);
        return reply.code(202).send({ success: true, data: message });
      } catch (error) {
        req.log.error({ error: whatsappLogErrorContext(error) }, 'WhatsApp message queue failed');
        const raced = await WhatsappMessage.query().findOne({
          company_id: companyId,
          idempotency_key: idempotencyKey,
        });
        if (mediaKey && (directUploadTicketId ? mediaKey !== upload.mediaKey : true))
          await ctx.options.attachmentStorage.delete(mediaKey).catch(() => {});
        if (raced) {
          if (raced.request_hash === requestHash)
            return reply.code(202).send({ success: true, data: raced });
          return reply
            .code(409)
            .send({ success: false, error: 'Idempotency key was used for another message' });
        }
        if (error instanceof UploadTicketConsumedError)
          return reply.code(409).send({ success: false, error: 'Upload ticket was already used' });
        return reply.code(mediaKey ? 503 : 500).send({
          success: false,
          error: mediaKey
            ? 'Media storage or queue is unavailable. Try again.'
            : 'Message could not be queued. Try again.',
        });
      }
    }
  );
}

export function route39(app: FastifyInstance, _ctx: WhatsappRouteContext): void {
  app.post<{ Params: Params }>(
    '/whatsapp/messages/:id/forward',
    whatsappRateLimit(20),
    async (req, reply) => {
      const companyId = requireCompany(req, reply);
      if (!companyId) return;
      if (!requireWhatsAppAction(req, reply, 'whatsapp.message', 'create')) return;
      const sourceId = id(req.params.id);
      const body = isRecord(req.body) ? req.body : null;
      if (
        !sourceId ||
        !body ||
        Object.keys(body).some((key) => key !== 'conversation_id') ||
        !Number.isSafeInteger(body.conversation_id) ||
        Number(body.conversation_id) < 1
      )
        return reply.code(400).send({ success: false, error: 'Invalid forward request' });
      const idempotencyKey = req.headers['idempotency-key'];
      if (
        typeof idempotencyKey !== 'string' ||
        idempotencyKey.length < 8 ||
        idempotencyKey.length > 128 ||
        !/^[A-Za-z0-9._:-]+$/u.test(idempotencyKey)
      )
        return reply
          .code(400)
          .send({ success: false, error: 'A valid Idempotency-Key is required' });
      const [source, destination, account] = await Promise.all([
        WhatsappMessage.query().findOne({ id: sourceId, company_id: companyId }),
        WhatsappConversation.query().findOne({
          id: Number(body.conversation_id),
          company_id: companyId,
        }),
        WhatsappAccount.query().findOne({ company_id: companyId }),
      ]);
      if (!source)
        return reply.code(404).send({ success: false, error: 'Source message not found' });
      if (source.provider_type)
        return reply
          .code(409)
          .send({ success: false, error: 'This message type cannot be forwarded yet' });
      if (!destination)
        return reply
          .code(404)
          .send({ success: false, error: 'Destination conversation not found' });
      const requestHash = createHash('sha256')
        .update(
          JSON.stringify({
            source_message_id: source.id,
            destination_conversation_id: destination.id,
          })
        )
        .digest('hex');
      const existing = await WhatsappMessage.query().findOne({
        company_id: companyId,
        idempotency_key: idempotencyKey,
      });
      if (existing) {
        if (existing.request_hash !== requestHash)
          return reply
            .code(409)
            .send({ success: false, error: 'Idempotency key was used for another message' });
        return reply.code(202).send({ success: true, data: existing });
      }
      if (
        !source.external_id ||
        source.external_id.startsWith('pending:') ||
        source.external_id.startsWith('gowa-')
      )
        return reply
          .code(409)
          .send({ success: false, error: 'Source message is not available to forward' });
      if (!['received', 'sent', 'delivered', 'read'].includes(source.status))
        return reply
          .code(409)
          .send({ success: false, error: 'Source message is not available to forward' });
      if (!account?.gateway_device_id || account.status !== 'connected')
        return reply.code(409).send({ success: false, error: 'WhatsApp account is not connected' });
      try {
        const forwarded = await app.db.transaction(async (trx) => {
          const inserted = await WhatsappMessage.query(trx).insertAndFetch({
            company_id: companyId,
            account_id: account.id,
            conversation_id: destination.id,
            external_id: `pending:${idempotencyKey}`.slice(0, 255),
            idempotency_key: idempotencyKey,
            request_hash: requestHash,
            direction: 'outbound',
            message_type: source.message_type,
            content: source.content,
            status: 'queued',
            attempt_count: 0,
            retryable: false,
            media_mime_type: source.media_mime_type,
            media_file_name: source.media_file_name,
            is_forwarded: true,
            forward_from_external_id: source.external_id,
          } as never);
          await OutboxEvent.query(trx).insert({
            event_type: WHATSAPP_SEND_EVENT,
            aggregate_model: 'whatsapp.message',
            aggregate_id: inserted.id,
            company_id: companyId,
            payload: JSON.stringify({ message_id: inserted.id }),
            status: 'pending',
            attempts: 0,
            max_attempts: 4,
            available_at: new Date().toISOString(),
          });
          await WhatsappConversation.query(trx)
            .where({ id: destination.id, company_id: companyId })
            .patch({
              last_message: source.content || source.media_file_name || `[${source.message_type}]`,
              last_message_at: new Date().toISOString(),
            });
          await recordWhatsAppAudit(
            req,
            'whatsapp.message',
            'forward_queued',
            inserted.id,
            companyId,
            trx
          );
          return inserted;
        });
        return reply.code(202).send({ success: true, data: forwarded });
      } catch (error) {
        req.log.error({ error: whatsappLogErrorContext(error) }, 'WhatsApp forward queue failed');
        const raced = await WhatsappMessage.query().findOne({
          company_id: companyId,
          idempotency_key: idempotencyKey,
        });
        if (raced?.request_hash === requestHash)
          return reply.code(202).send({ success: true, data: raced });
        if (raced)
          return reply
            .code(409)
            .send({ success: false, error: 'Idempotency key was used for another message' });
        return reply
          .code(503)
          .send({ success: false, error: 'Message could not be queued. Try again.' });
      }
    }
  );
}

export function route40(app: FastifyInstance, _ctx: WhatsappRouteContext): void {
  app.post<{ Params: Params }>(
    '/whatsapp/messages/:id/retry',
    whatsappRateLimit(10),
    async (req, reply) => {
      const companyId = requireCompany(req, reply);
      if (!companyId) return;
      if (!requireWhatsAppAction(req, reply, 'whatsapp.message', 'create')) return;
      const messageId = id(req.params.id);
      if (!messageId) return reply.code(400).send({ success: false, error: 'Invalid message ID' });
      const current = await WhatsappMessage.query().findOne({
        id: messageId,
        company_id: companyId,
        direction: 'outbound',
      });
      if (!current) return reply.code(404).send({ success: false, error: 'Message not found' });
      if (current.status === 'queued' || current.status === 'sending')
        return reply.code(202).send({ success: true, data: current });
      if (current.status !== 'failed' || !current.retryable)
        return reply.code(409).send({
          success: false,
          error:
            current.status === 'unknown'
              ? 'Delivery is uncertain. Verify the WhatsApp chat before trying again.'
              : 'This message cannot be retried.',
        });
      const message = await app.db.transaction(async (trx) => {
        const updated = await WhatsappMessage.query(trx)
          .where({ id: messageId, company_id: companyId, status: 'failed', retryable: true })
          .patch({ status: 'queued', retryable: false, last_error: null });
        if (updated !== 1) return null;
        await OutboxEvent.query(trx).insert({
          event_type: WHATSAPP_SEND_EVENT,
          aggregate_model: 'whatsapp.message',
          aggregate_id: messageId,
          company_id: companyId,
          payload: JSON.stringify({ message_id: messageId }),
          status: 'pending',
          attempts: 0,
          max_attempts: 4,
          available_at: new Date().toISOString(),
        });
        await recordWhatsAppAudit(
          req,
          'whatsapp.message',
          'retry_queued',
          messageId,
          companyId,
          trx
        );
        return WhatsappMessage.query(trx).findOne({ id: messageId, company_id: companyId });
      });
      if (!message) {
        const latest = await WhatsappMessage.query().findOne({
          id: messageId,
          company_id: companyId,
        });
        if (latest?.status === 'queued' || latest?.status === 'sending')
          return reply.code(202).send({ success: true, data: latest });
        return reply.code(409).send({ success: false, error: 'Message is no longer retryable' });
      }
      return reply.code(202).send({ success: true, data: message });
    }
  );
}
