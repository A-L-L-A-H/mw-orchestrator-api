/**
 * Contact lookups against the provider and contact profile/avatar management.
 *
 * 3 route handlers, moved verbatim from whatsapp.routes.ts.
 * Registration order lives in index.ts; do not reorder or rename the exports.
 */
import type { FastifyInstance } from 'fastify';

// >>> managed imports (scripts/.emit-whatsapp-imports.mjs)
import { WhatsappAccount, WhatsappConversation } from '../../whatsapp/models.js';
import { gowaRequest } from '../../whatsapp/gowa-client.js';
import { sniffMime } from '../../whatsapp/media.js';
import { randomUUID } from 'node:crypto';
import { isRecord } from '@moonwitness/types';
import parsePhoneNumberFromString from 'libphonenumber-js/max';
import { requireCompany } from '../../http/guards.js';
import { whatsappLogErrorContext } from '../../whatsapp/log-redaction.js';
import {
  id,
  readBoundedAvatar,
  recordWhatsAppAudit,
  requireWhatsAppAction,
  trustedWhatsAppAvatarUrl,
  whatsappRateLimit,
} from './helpers.js';
import type { Params, WhatsappRouteContext } from './types.js';
// <<< managed imports

export function route16(app: FastifyInstance, _ctx: WhatsappRouteContext): void {
  app.post<{ Body: unknown }>(
    '/whatsapp/contacts/check',
    whatsappRateLimit(10),
    async (req, reply) => {
      const companyId = requireCompany(req, reply);
      if (!companyId) return;
      if (!requireWhatsAppAction(req, reply, 'whatsapp.conversation', 'create')) return;
      const body = isRecord(req.body) ? req.body : null;
      const rawPhone = typeof body?.phone === 'string' ? body.phone.trim() : '';
      const compactPhone = rawPhone.replace(/[\s().-]/gu, '');
      const phone = compactPhone.startsWith('+') ? compactPhone.slice(1) : compactPhone;
      const parsedPhone = /^\d+$/u.test(phone)
        ? parsePhoneNumberFromString(`+${phone}`)
        : undefined;
      if (
        !body ||
        Object.keys(body).some((key) => key !== 'phone') ||
        !/^[1-9]\d{7,14}$/u.test(phone) ||
        !parsedPhone?.isValid()
      )
        return reply.code(400).send({
          success: false,
          error: 'Enter a valid international phone number (8–15 digits)',
        });
      const account = await WhatsappAccount.query().findOne({ company_id: companyId });
      if (!account || account.status !== 'connected' || !account.gateway_device_id)
        return reply.code(409).send({ success: false, error: 'WhatsApp account is not connected' });
      try {
        const check = await gowaRequest<{ is_on_whatsapp?: unknown }>(
          `/user/check?phone=${encodeURIComponent(parsedPhone.number.slice(1))}`,
          { deviceId: account.gateway_device_id }
        );
        if (typeof check.is_on_whatsapp !== 'boolean')
          return reply
            .code(502)
            .send({ success: false, error: 'WhatsApp number could not be verified' });
        return reply.send({
          success: true,
          data: { phone: parsedPhone.number, is_on_whatsapp: check.is_on_whatsapp },
        });
      } catch (error) {
        req.log.warn({ error: whatsappLogErrorContext(error) }, 'WhatsApp number check failed');
        return reply
          .code(502)
          .send({ success: false, error: 'WhatsApp number could not be verified' });
      }
    }
  );
}

export function route29(app: FastifyInstance, _ctx: WhatsappRouteContext): void {
  app.get<{ Params: Params }>(
    '/whatsapp/conversations/:id/contact',
    whatsappRateLimit(30),
    async (req, reply) => {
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
      if (conversation.is_group) {
        return reply.send({
          success: true,
          data: { name: conversation.name, phone_number: null, verified_name: null, status: null },
        });
      }
      const phoneMatch = String(conversation.jid).match(/^(\d{5,20})@s\.whatsapp\.net$/u);
      if (!phoneMatch) {
        return reply.send({
          success: true,
          data: { name: conversation.name, phone_number: null, verified_name: null, status: null },
        });
      }
      const account = await WhatsappAccount.query().findOne({ company_id: companyId });
      if (!account?.gateway_device_id)
        return reply.code(503).send({ success: false, error: 'WhatsApp account is unavailable' });
      const [profileResult, avatarResult] = await Promise.allSettled([
        gowaRequest<Record<string, unknown>>(
          `/user/info?phone=${encodeURIComponent(conversation.jid)}`,
          { deviceId: account.gateway_device_id }
        ),
        gowaRequest<{ url?: unknown; id?: unknown }>(
          `/user/avatar?phone=${encodeURIComponent(conversation.jid)}&is_preview=true`,
          { deviceId: account.gateway_device_id }
        ),
      ]);
      const profile = profileResult.status === 'fulfilled' ? profileResult.value : {};
      const avatar = avatarResult.status === 'fulfilled' ? avatarResult.value : {};
      const profileSyncedAt =
        profileResult.status === 'fulfilled' ? new Date().toISOString() : null;
      const verifiedName =
        typeof profile.verified_name === 'string' ? profile.verified_name.slice(0, 255) : null;
      const contactStatus =
        typeof profile.status === 'string' ? profile.status.slice(0, 2000) : null;
      const pictureId = typeof avatar.id === 'string' ? avatar.id.slice(0, 255) : null;
      if (profileSyncedAt || pictureId) {
        const profileUpdate: Record<string, string> = {};
        if (verifiedName) profileUpdate.contact_verified_name = verifiedName;
        if (contactStatus) profileUpdate.contact_status = contactStatus;
        if (pictureId) profileUpdate.contact_picture_id = pictureId;
        if (profileSyncedAt) profileUpdate.contact_profile_synced_at = profileSyncedAt;
        if (Object.keys(profileUpdate).length > 0)
          await app
            .db('whatsapp_conversations')
            .where({ id: conversationId, company_id: companyId })
            .update(profileUpdate);
      }
      return reply.send({
        success: true,
        data: {
          name: conversation.name,
          phone_number: phoneMatch[1],
          verified_name: verifiedName ?? conversation.contact_verified_name ?? null,
          status: contactStatus ?? conversation.contact_status ?? null,
          picture_id: pictureId ?? conversation.contact_picture_id ?? null,
          avatar_available:
            trustedWhatsAppAvatarUrl(avatar.url) !== null ||
            Boolean(conversation.contact_avatar_key),
          synced_at: profileSyncedAt ?? conversation.contact_profile_synced_at ?? null,
        },
      });
    }
  );
}

export function route30(app: FastifyInstance, ctx: WhatsappRouteContext): void {
  app.get<{ Params: Params }>(
    '/whatsapp/conversations/:id/contact/avatar',
    whatsappRateLimit(30),
    async (req, reply) => {
      const companyId = requireCompany(req, reply);
      if (!companyId) return;
      const conversationId = id(req.params.id);
      if (!conversationId)
        return reply.code(400).send({ success: false, error: 'Invalid conversation ID' });
      const conversation = await WhatsappConversation.query()
        .findOne({
          id: conversationId,
          company_id: companyId,
        })
        .select(
          'id',
          'company_id',
          'jid',
          'is_group',
          'contact_avatar_picture_id',
          'contact_avatar_key'
        );
      if (!conversation)
        return reply.code(404).send({ success: false, error: 'Conversation not found' });
      const phoneMatch = String(conversation.jid).match(/^(\d{5,20})@s\.whatsapp\.net$/u);
      if (conversation.is_group || !phoneMatch)
        return reply.code(404).send({ success: false, error: 'Contact avatar is unavailable' });
      const account = await WhatsappAccount.query().findOne({ company_id: companyId });
      if (!account?.gateway_device_id)
        return reply.code(503).send({ success: false, error: 'WhatsApp account is unavailable' });
      const [avatarCache] = await app
        .db('whatsapp_conversations')
        .where({ id: conversationId, company_id: companyId })
        .select('contact_avatar_picture_id', 'contact_avatar_key');
      const sendCachedAvatar = async () => {
        if (typeof avatarCache?.contact_avatar_key !== 'string') return null;
        const cached = await ctx.options.attachmentStorage.get(avatarCache.contact_avatar_key);
        const cachedMime = cached ? sniffMime(cached) : null;
        if (
          !cached ||
          !cachedMime ||
          !['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(cachedMime)
        )
          return null;
        await recordWhatsAppAudit(
          req,
          'whatsapp.conversation',
          'contact_avatar_access',
          conversationId,
          companyId
        );
        reply
          .header('content-type', cachedMime)
          .header('content-length', String(cached.length))
          .header('content-disposition', 'inline')
          .header('x-content-type-options', 'nosniff')
          .header('content-security-policy', "default-src 'none'; sandbox; base-uri 'none'")
          .header('cache-control', 'private, max-age=300')
          .header('vary', 'Authorization, X-Company-Id')
          .send(cached);
        return true;
      };
      try {
        const avatar = await gowaRequest<{ url?: unknown; id?: unknown }>(
          `/user/avatar?phone=${encodeURIComponent(conversation.jid)}&is_preview=true`,
          { deviceId: account.gateway_device_id }
        );
        const avatarUrl = trustedWhatsAppAvatarUrl(avatar.url);
        const pictureId = typeof avatar.id === 'string' ? avatar.id.slice(0, 255) : null;
        if (
          pictureId &&
          avatarCache?.contact_avatar_picture_id === pictureId &&
          typeof avatarCache.contact_avatar_key === 'string'
        ) {
          const cached = await sendCachedAvatar();
          if (cached) return cached;
        }
        if (typeof avatar.url === 'string' && avatar.url.length > 0 && !avatarUrl)
          return reply.code(404).send({ success: false, error: 'Contact avatar is unavailable' });
        if (!avatarUrl) {
          const cached = await sendCachedAvatar();
          if (cached) return cached;
          return reply.code(404).send({ success: false, error: 'Contact avatar is unavailable' });
        }
        const fetchAvatar = ctx.options.fetchContactAvatar ?? globalThis.fetch.bind(globalThis);
        const response = await fetchAvatar(avatarUrl, {
          redirect: 'error',
          signal: AbortSignal.timeout(5_000),
        });
        if (!response.ok) {
          await response.body?.cancel();
          return reply.code(response.status === 404 ? 404 : 502).send({
            success: false,
            error: 'Contact avatar could not be loaded',
          });
        }
        const bytes = await readBoundedAvatar(response);
        const mime = sniffMime(bytes);
        if (!mime || !['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(mime))
          return reply.code(502).send({ success: false, error: 'Contact avatar is invalid' });
        if (pictureId) {
          const newKey = randomUUID();
          await ctx.options.attachmentStorage.put(newKey, bytes);
          try {
            await app
              .db('whatsapp_conversations')
              .where({ id: conversationId, company_id: companyId })
              .update({
                contact_picture_id: pictureId,
                contact_avatar_picture_id: pictureId,
                contact_avatar_key: newKey,
              });
          } catch (error) {
            await ctx.options.attachmentStorage.delete(newKey).catch(() => undefined);
            throw error;
          }
          if (conversation.contact_avatar_key && conversation.contact_avatar_key !== newKey)
            await ctx.options.attachmentStorage
              .delete(conversation.contact_avatar_key)
              .catch((error: unknown) => {
                req.log.warn(
                  { error: whatsappLogErrorContext(error) },
                  'Stale WhatsApp contact avatar cleanup failed'
                );
              });
        }
        await recordWhatsAppAudit(
          req,
          'whatsapp.conversation',
          'contact_avatar_access',
          conversationId,
          companyId
        );
        return reply
          .header('content-type', mime)
          .header('content-length', String(bytes.length))
          .header('content-disposition', 'inline')
          .header('x-content-type-options', 'nosniff')
          .header('content-security-policy', "default-src 'none'; sandbox; base-uri 'none'")
          .header('cache-control', 'private, max-age=300')
          .header('vary', 'Authorization, X-Company-Id')
          .send(bytes);
      } catch (error) {
        req.log.warn(
          { error: whatsappLogErrorContext(error) },
          'WhatsApp contact avatar fetch failed'
        );
        const cached = await sendCachedAvatar();
        if (cached) return cached;
        return reply
          .code(502)
          .send({ success: false, error: 'Contact avatar could not be loaded' });
      }
    }
  );
}
