import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { installAddons } from '@moonwitness/orm';
import { manifest as baseManifest } from '@moonwitness/orm-base';
import { Model } from 'objection';
import knex, { type Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeS3AttachmentStorage,
  S3AttachmentStorage,
  type AttachmentStorage,
} from '@moonwitness/orm-storage';
import { whatsappRoutes } from '../src/routes/whatsapp.routes.js';
import { whatsappManifest } from '../src/whatsapp/manifest.js';
import { createHmac, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import { MAX_ATTACHMENT_BYTES } from '@moonwitness/types';
import { dispatchOneOutboxEvent, jobsManifest } from '@moonwitness/jobs';
import { manifest as notificationManifest } from '@moonwitness/orm-notification';
import { manifest as organizationManifest } from '@moonwitness/orm-organization';
import {
  dispatchQueuedWhatsAppMessage,
  registerWhatsAppOutboxConsumer,
} from '../src/whatsapp/outbox-consumer.js';
import {
  MalwareScannerUnavailableError,
  type AttachmentScanner,
} from '../src/whatsapp/clamav-scanner.js';

const postgres = process.env.WHATSAPP_TEST_POSTGRES === 'true';

function pngFixture(size = 68): Buffer {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l5sAAAAASUVORK5CYII=',
    'base64'
  );
  if (size <= png.length) return png.subarray(0, size);
  const result = Buffer.alloc(size);
  png.copy(result);
  return result;
}

function multipartPayload(
  fields: Record<string, string>,
  file?: { name: string; mime: string; bytes: Buffer }
): { payload: Buffer; contentType: string } {
  const boundary = `mw-test-${randomUUID()}`;
  const chunks: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
      )
    );
  }
  if (file) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="media"; filename="${file.name}"\r\nContent-Type: ${file.mime}\r\n\r\n`
      )
    );
    chunks.push(file.bytes, Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

describe('WhatsApp API GoWA bridge', () => {
  let db: Knex;
  let app: ReturnType<typeof Fastify>;
  let companyId: number;
  let foreignCompanyId: number;
  let loadFixtureCompanyIds: number[] = [];
  let schema: string;
  let deviceExists = false;
  let deviceLookupReturnsInternalError = false;
  let deviceListUsesV96Shape = false;
  let providerConnected = false;
  let providerLoggedIn: boolean | null = null;
  let providerDeviceStatusJidMissing = false;
  let providerAppStatusUnavailable = false;
  let providerAppStatusDeviceIds: Array<string | null> = [];
  let providerStatusUnavailable = false;
  let providerStatusMissing = false;
  let onDeviceStatusRequest: (() => void) | null = null;
  let deviceStatusGate: Promise<void> | null = null;
  let qrExpired = false;
  let qrLoginCount = 0;
  let deviceCreateCount = 0;
  let deviceListCount = 0;
  let providerChats: Array<Record<string, unknown>> = [];
  let providerChatRequests: URL[] = [];
  let providerChatActions: Array<{ path: string; body: Record<string, unknown> }> = [];
  let providerWebhookUpdates: Array<{ path: string; body: Record<string, unknown> }> = [];
  let providerMessages: Array<Record<string, unknown>> = [];
  let providerMessageRequests: URL[] = [];
  let providerReadRequests: URL[] = [];
  let providerReadBodies: Array<Record<string, unknown>> = [];
  let failReadReceipt = false;
  let failPreviewFetch = false;
  let failPreviewOffset: number | null = null;
  let failTextSend = false;
  let failTextBeforeAcceptance = false;
  let textSendFailureStatus = 503;
  let acceptThenTimeout = false;
  let providerTextSendCount = 0;
  let providerTextSendBodies: Array<Record<string, unknown>> = [];
  let failAttachmentPut = false;
  let scanAsInfected = false;
  let scannerUnavailable = false;
  let providerImageSendCount = 0;
  let providerImageMentions: string[] = [];
  let providerVideoSendCount = 0;
  let providerVideoMentions: string[] = [];
  let providerFileMentions: string[] = [];
  let providerImageReplyIds: string[] = [];
  let providerAudioSendCount = 0;
  let providerAudioSendFields: string[] = [];
  let providerAudioCaption = '';
  let providerFileSendCount = 0;
  let providerFileSendFields: string[] = [];
  let providerFileCaption = '';
  let providerForwardRequests: Array<{ sourceId: string; body: Record<string, unknown> }> = [];
  let providerReactionRequests: Array<{ messageId: string; body: Record<string, unknown> }> = [];
  let providerMessageMutationRequests: Array<{
    operation: string;
    messageId: string;
    body: Record<string, unknown>;
  }> = [];
  let providerDownloadBytes = Buffer.alloc(0);
  let providerDownloadDeclaredLength: number | null = null;
  let providerDownloadFileName = 'incoming.png';
  const directUploadTypes = new Map<string, string>();
  let streamPutCount = 0;
  let streamGetCount = 0;
  let videoPosterCallCount = 0;
  let bufferGetCount = 0;
  let providerAvatarUrl = 'https://pps.whatsapp.net/avatar.png';
  let providerAvatarId = 'avatar-1';
  let providerAvatarRequests: URL[] = [];
  let avatarCdnFetchCount = 0;
  let groupMetadataFails = false;
  let providerGroupInfo: Record<string, unknown> = {
    name: 'Project Group',
    topic: 'Project updates',
    participant_count: 2,
  };
  let providerGroupParticipants: Array<Record<string, unknown>> = [
    {
      jid: '628111111111@s.whatsapp.net',
      phone_number: '628111111111@s.whatsapp.net',
      display_name: 'Rani\u202E',
      is_admin: true,
      is_super_admin: false,
    },
    { jid: '987654321@lid', display_name: 'Anonymous member' },
    { jid: 'bad\u0000jid@lid', display_name: 'Invalid' },
  ];
  let providerGroupCreateRequests: Array<Record<string, unknown>> = [];
  let providerGroupCreateFailureStatus: number | null = null;
  let providerGroupActionRequests: Array<{ path: string; body: Record<string, unknown> }> = [];
  let providerGroupActionStatus = 200;
  let providerGroupActionResult: unknown = null;
  let providerGroupSettingRequests: Array<{ path: string; body: Record<string, unknown> }> = [];
  let providerGroupSettingStatus = 200;
  let providerGroupInviteLink = 'https://chat.whatsapp.com/AbCdEfGh12345678';
  let providerGroupInviteRequests: URL[] = [];
  let providerGroupLeaveRequests: Array<Record<string, unknown>> = [];
  let providerGroupLeaveStatus: number | null = null;
  let providerGroupMetadataStatus: number | null = null;
  let providerGroupInvitePreviewRequests: URL[] = [];
  let providerGroupJoinRequests: Array<Record<string, unknown>> = [];
  let providerGroupJoinStatus: number | null = null;
  let profileRequestsFail = false;
  let phoneCheckResult: boolean | null = true;
  let phoneCheckRequests: URL[] = [];
  const previousGateway = process.env.WHATSAPP_GATEWAY_URL;
  const previousGatewayUsername = process.env.WHATSAPP_GATEWAY_USERNAME;
  const previousGatewayPassword = process.env.WHATSAPP_GATEWAY_PASSWORD;
  const previousWebhookUrl = process.env.WHATSAPP_WEBHOOK_URL;
  const previousWebhookSecret = process.env.WHATSAPP_WEBHOOK_SECRET;
  const stored = new Map<string, Buffer>();
  const attachmentScanner: AttachmentScanner = {
    async scan(source) {
      const chunks: Buffer[] = [];
      for await (const chunk of source) chunks.push(Buffer.from(chunk));
      if (scannerUnavailable) throw new MalwareScannerUnavailableError();
      const bytes = Buffer.concat(chunks);
      return scanAsInfected || bytes.includes(Buffer.from('EICAR-TEST-FILE'))
        ? { status: 'infected', signature: 'EICAR-Test-Signature' }
        : { status: 'clean' };
    },
    async ping() {
      return !scannerUnavailable;
    },
  };
  const memoryStorage: AttachmentStorage = {
    async put(key, content) {
      stored.set(key, Buffer.from(content));
      return { key, sizeBytes: content.byteLength, checksum: 'test' };
    },
    async get(key) {
      bufferGetCount++;
      return stored.get(key) ?? null;
    },
    async putStream(key, content) {
      streamPutCount++;
      const chunks: Buffer[] = [];
      for await (const chunk of content) chunks.push(Buffer.from(chunk));
      return this.put(key, Buffer.concat(chunks));
    },
    async getStream(key) {
      streamGetCount++;
      const content = stored.get(key) ?? null;
      return content ? Readable.from([content]) : null;
    },
    async delete(key) {
      stored.delete(key);
    },
    async *list() {
      for (const [key, content] of stored)
        yield { key, sizeBytes: content.length, checksum: 'test' };
    },
  };
  let activeStorage: AttachmentStorage = memoryStorage;
  const storage: AttachmentStorage & {
    createPresignedUpload: (
      key: string,
      contentType: string,
      maxSizeBytes: number,
      expiresInSeconds?: number
    ) => Promise<{
      url: string;
      method: 'POST';
      fields: Record<string, string>;
      minSizeBytes: 1;
      maxSizeBytes: number;
      expiresInSeconds: number;
    }>;
    head: (key: string) => Promise<{
      sizeBytes: number;
      contentType: string | null;
      checksum: string | null;
    } | null>;
  } = {
    async put(key, content) {
      if (failAttachmentPut) throw new Error('attachment storage unavailable');
      return activeStorage.put(key, content);
    },
    get: (key) => activeStorage.get(key),
    putStream: async (key, content, maxBytes) => {
      if (failAttachmentPut) throw new Error('attachment storage unavailable');
      return activeStorage.putStream
        ? activeStorage.putStream(key, content, maxBytes)
        : activeStorage.put(key, Buffer.concat(await Array.fromAsync(content)));
    },
    getStream: (key) =>
      activeStorage.getStream
        ? activeStorage.getStream(key)
        : activeStorage.get(key).then((content) => (content ? Readable.from([content]) : null)),
    async createPresignedUpload(key, contentType, maxSizeBytes, expiresInSeconds = 300) {
      directUploadTypes.set(key, contentType);
      return {
        url: 'https://storage.test/private-attachments',
        method: 'POST',
        fields: {
          key,
          'Content-Type': contentType,
          Policy: 'test-policy',
          'X-Amz-Signature': 'test-signature',
        },
        minSizeBytes: 1,
        maxSizeBytes,
        expiresInSeconds,
      };
    },
    async head(key) {
      const content = stored.get(key);
      return content
        ? {
            sizeBytes: content.byteLength,
            contentType: directUploadTypes.get(key) ?? null,
            checksum: null,
          }
        : null;
    },
    delete: (key) => activeStorage.delete(key),
    list: () => activeStorage.list(),
  };

  beforeAll(async () => {
    schema = `wa_test_${randomUUID().replaceAll('-', '')}`;
    db = postgres
      ? knex({
          client: 'pg',
          connection: process.env.WHATSAPP_TEST_DATABASE_URL ?? process.env.DATABASE_URL,
          searchPath: [schema],
        })
      : knex({
          client: 'better-sqlite3',
          connection: { filename: ':memory:' },
          useNullAsDefault: true,
        });
    if (postgres) await db.raw(`CREATE SCHEMA "${schema}"`);
    Model.knex(db);
    await installAddons(db, [
      baseManifest,
      jobsManifest,
      notificationManifest,
      organizationManifest,
      whatsappManifest,
    ]);
    companyId = Number((await db('companies').first('id'))?.id);
    const [foreignCompany] = await db('companies')
      .insert({ name: `WhatsApp isolation ${randomUUID()}`, timezone: 'UTC' })
      .returning(['id']);
    foreignCompanyId = Number(foreignCompany.id);
  }, 120_000);

  beforeEach(async () => {
    process.env.WHATSAPP_GATEWAY_URL = 'http://gowa.test';
    process.env.WHATSAPP_GATEWAY_USERNAME = 'test-gateway-user';
    process.env.WHATSAPP_GATEWAY_PASSWORD = 'test-gateway-password';
    delete process.env.WHATSAPP_WEBHOOK_URL;
    delete process.env.WHATSAPP_WEBHOOK_SECRET;
    deviceExists = false;
    deviceLookupReturnsInternalError = false;
    deviceListUsesV96Shape = false;
    providerConnected = false;
    providerLoggedIn = null;
    providerDeviceStatusJidMissing = false;
    providerAppStatusUnavailable = false;
    providerAppStatusDeviceIds = [];
    providerStatusUnavailable = false;
    providerStatusMissing = false;
    onDeviceStatusRequest = null;
    deviceStatusGate = null;
    qrExpired = false;
    qrLoginCount = 0;
    deviceCreateCount = 0;
    deviceListCount = 0;
    providerChats = [];
    providerChatRequests = [];
    providerChatActions = [];
    providerWebhookUpdates = [];
    providerMessages = [];
    providerMessageRequests = [];
    providerReadRequests = [];
    providerReadBodies = [];
    failReadReceipt = false;
    failPreviewFetch = false;
    failPreviewOffset = null;
    failTextSend = false;
    failTextBeforeAcceptance = false;
    textSendFailureStatus = 503;
    acceptThenTimeout = false;
    providerTextSendCount = 0;
    providerTextSendBodies = [];
    failAttachmentPut = false;
    scanAsInfected = false;
    scannerUnavailable = false;
    providerImageSendCount = 0;
    providerImageMentions = [];
    providerVideoSendCount = 0;
    providerVideoMentions = [];
    providerFileMentions = [];
    providerImageReplyIds = [];
    providerAudioSendCount = 0;
    providerAudioSendFields = [];
    providerAudioCaption = '';
    providerFileSendCount = 0;
    providerFileSendFields = [];
    providerFileCaption = '';
    providerForwardRequests = [];
    providerReactionRequests = [];
    providerMessageMutationRequests = [];
    providerDownloadBytes = pngFixture();
    providerDownloadDeclaredLength = null;
    providerDownloadFileName = 'incoming.png';
    streamPutCount = 0;
    streamGetCount = 0;
    videoPosterCallCount = 0;
    providerAvatarUrl = 'https://pps.whatsapp.net/avatar.png';
    providerAvatarId = 'avatar-1';
    providerAvatarRequests = [];
    avatarCdnFetchCount = 0;
    groupMetadataFails = false;
    providerGroupInfo = {
      name: 'Project Group',
      topic: 'Project updates',
      participant_count: 2,
      is_locked: false,
      is_announce: false,
      is_ephemeral: true,
    };
    providerGroupParticipants = [
      {
        jid: '628111111111@s.whatsapp.net',
        phone_number: '628111111111@s.whatsapp.net',
        display_name: 'Rani\u202E',
        is_admin: true,
        is_super_admin: false,
      },
      { jid: '987654321@lid', display_name: 'Anonymous member' },
      { jid: 'bad\u0000jid@lid', display_name: 'Invalid' },
    ];
    providerGroupCreateRequests = [];
    providerGroupCreateFailureStatus = null;
    providerGroupActionRequests = [];
    providerGroupActionStatus = 200;
    providerGroupActionResult = null;
    providerGroupSettingRequests = [];
    providerGroupSettingStatus = 200;
    providerGroupInviteLink = 'https://chat.whatsapp.com/AbCdEfGh12345678';
    providerGroupInviteRequests = [];
    providerGroupLeaveRequests = [];
    providerGroupLeaveStatus = null;
    providerGroupMetadataStatus = null;
    providerGroupInvitePreviewRequests = [];
    providerGroupJoinRequests = [];
    providerGroupJoinStatus = null;
    profileRequestsFail = false;
    phoneCheckResult = true;
    phoneCheckRequests = [];
    bufferGetCount = 0;
    stored.clear();
    directUploadTypes.clear();
    activeStorage = memoryStorage;
    const mockFetch = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = init?.method ?? 'GET';
      const json = (results: unknown, status = 200) =>
        new Response(
          JSON.stringify({ status, code: status < 400 ? 'SUCCESS' : 'ERROR', results }),
          {
            status,
            headers: { 'content-type': 'application/json' },
          }
        );
      if (url.pathname === '/devices' && method === 'POST') {
        deviceCreateCount++;
        deviceExists = true;
        return json({ device_id: 'moonwitness-company-' + companyId });
      }
      if (url.pathname === '/devices' && method === 'GET') {
        deviceListCount++;
        if (deviceListUsesV96Shape)
          return json(
            deviceExists
              ? [
                  {
                    id: 'moonwitness-company-' + companyId,
                    state: 'connected',
                    jid: 'test@s.whatsapp.net',
                  },
                ]
              : null
          );
        return json(deviceExists ? [{ device_id: 'moonwitness-company-' + companyId }] : null);
      }
      if (/^\/devices\/[^/]+\/webhook$/u.test(url.pathname) && method === 'PATCH') {
        providerWebhookUpdates.push({
          path: url.pathname,
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return json({});
      }
      if (/^\/devices\/[^/]+$/u.test(url.pathname) && method === 'GET')
        return deviceLookupReturnsInternalError
          ? json({ message: 'device not found' }, 500)
          : deviceExists
            ? json({ device_id: 'moonwitness-company-' + companyId })
            : json({ message: 'not found' }, 404);
      if (/^\/devices\/[^/]+\/status$/u.test(url.pathname)) {
        onDeviceStatusRequest?.();
        if (deviceStatusGate) await deviceStatusGate;
        if (providerStatusUnavailable) return json({ message: 'temporary status outage' }, 503);
        if (providerStatusMissing) return json({ message: 'device status not found' }, 404);
        return json({
          device_id: 'moonwitness-company-' + companyId,
          is_connected: providerConnected,
          is_logged_in: providerLoggedIn ?? providerConnected,
          jid:
            !providerDeviceStatusJidMissing && (providerLoggedIn ?? providerConnected)
              ? '6281234567890@s.whatsapp.net'
              : '',
        });
      }
      if (url.pathname === '/app/status') {
        providerAppStatusDeviceIds.push(new Headers(init?.headers).get('x-device-id'));
        if (providerAppStatusUnavailable)
          return json({ message: 'optional account detail unavailable' }, 503);
        return json({
          device_id: new Headers(init?.headers).get('x-device-id'),
          is_connected: providerConnected,
          is_logged_in: providerLoggedIn ?? providerConnected,
          jid: (providerLoggedIn ?? providerConnected) ? '6281234567890@s.whatsapp.net' : '',
        });
      }
      if (/^\/devices\/[^/]+\/login$/u.test(url.pathname)) {
        qrLoginCount++;
        return json({ qr_link: 'http://localhost:3000/statics/images/qrcode/test.png' });
      }
      if (url.pathname === '/statics/images/qrcode/test.png' && qrExpired)
        return json({ message: 'QR expired' }, 404);
      if (url.pathname === '/statics/images/qrcode/test.png')
        return new Response(Buffer.from('qr-image'), { headers: { 'content-type': 'image/png' } });
      if (url.pathname === '/chats') {
        providerChatRequests.push(url);
        const archived = url.searchParams.get('archived');
        return json({
          data: providerChats.filter(
            (chat) => archived === null || String(chat.archived === true) === archived
          ),
        });
      }
      if (url.pathname === '/user/info')
        if (profileRequestsFail) return json({ error: 'provider unavailable' }, 503);
        else return json({ verified_name: 'Verified Contact', status: 'Available for work' });
      if (url.pathname === '/user/avatar') {
        providerAvatarRequests.push(url);
        if (profileRequestsFail) return json({ error: 'provider unavailable' }, 503);
        return json({ url: providerAvatarUrl, id: providerAvatarId });
      }
      if (url.pathname === '/user/check') {
        phoneCheckRequests.push(url);
        return json(phoneCheckResult === null ? {} : { is_on_whatsapp: phoneCheckResult });
      }
      if (url.pathname === '/group/info')
        return providerGroupMetadataStatus
          ? json({ message: 'group unavailable' }, providerGroupMetadataStatus)
          : groupMetadataFails
            ? json({ message: 'provider unavailable' }, 503)
            : json(providerGroupInfo);
      if (url.pathname === '/group/participants' && method === 'GET')
        return providerGroupMetadataStatus
          ? json({ message: 'group unavailable' }, providerGroupMetadataStatus)
          : groupMetadataFails
            ? json({ message: 'provider unavailable' }, 503)
            : json({
                group_id: url.searchParams.get('group_id'),
                participants: providerGroupParticipants,
              });
      if (
        (url.pathname === '/group/locked' || url.pathname === '/group/announce') &&
        method === 'POST'
      ) {
        providerGroupSettingRequests.push({
          path: url.pathname,
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return json({}, providerGroupSettingStatus);
      }
      if (url.pathname === '/group/invite-link' && method === 'GET') {
        providerGroupInviteRequests.push(url);
        return json({ invite_link: providerGroupInviteLink });
      }
      if (url.pathname === '/group/info-from-link' && method === 'GET') {
        providerGroupInvitePreviewRequests.push(url);
        return json({
          group_id: '120363000000004@g.us',
          name: 'Joined by invite',
          topic: 'Invite preview topic',
          participant_count: 8,
        });
      }
      if (url.pathname === '/group/join-with-link' && method === 'POST') {
        providerGroupJoinRequests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        if (providerGroupJoinStatus)
          return json({ message: 'gateway failure' }, providerGroupJoinStatus);
        return json({ message: 'joined group' });
      }
      if (url.pathname === '/group/leave' && method === 'POST') {
        providerGroupLeaveRequests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        if (providerGroupLeaveStatus)
          return json({ message: 'provider unavailable' }, providerGroupLeaveStatus);
        return json({ message: 'left group' });
      }
      if (url.pathname === '/group' && method === 'POST') {
        providerGroupCreateRequests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        if (providerGroupCreateFailureStatus)
          return json({ message: 'provider unavailable' }, providerGroupCreateFailureStatus);
        return json({ group_id: '120363123456789@g.us' });
      }
      if (
        /^\/group\/participants(?:\/(?:remove|promote|demote))?$/u.test(url.pathname) &&
        method === 'POST'
      ) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        providerGroupActionRequests.push({ path: url.pathname, body });
        const participants = Array.isArray(body.participants) ? body.participants : [];
        const result =
          providerGroupActionResult ??
          participants.map((participant) => ({
            participant: `${String(participant)}@s.whatsapp.net`,
            status: 'success',
          }));
        return json(result, providerGroupActionStatus);
      }
      if (/^\/chat\/.+\/(archive|pin)$/u.test(url.pathname) && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const path = url.pathname.endsWith('/archive') ? 'archive' : 'pin';
        providerChatActions.push({ path, body });
        const jid = decodeURIComponent(
          url.pathname.slice('/chat/'.length).replace(/\/(archive|pin)$/u, '')
        );
        if (path === 'archive') {
          const chat = providerChats.find((item) => item.jid === jid);
          if (chat) chat.archived = body.archived;
        }
        return json({
          [path === 'archive' ? 'archived' : 'pinned']:
            body[path === 'archive' ? 'archived' : 'pinned'],
        });
      }
      if (url.pathname.startsWith('/chat/') && url.pathname.endsWith('/messages')) {
        providerMessageRequests.push(url);
        return failPreviewFetch || Number(url.searchParams.get('offset') ?? 0) === failPreviewOffset
          ? json({ message: 'temporary preview failure' }, 503)
          : json({
              data: providerMessages.slice(
                Number(url.searchParams.get('offset') ?? 0),
                Number(url.searchParams.get('offset') ?? 0) +
                  Number(url.searchParams.get('limit') ?? 100)
              ),
            });
      }
      if (/^\/message\/[^/]+\/read$/u.test(url.pathname) && method === 'POST') {
        providerReadRequests.push(url);
        providerReadBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return failReadReceipt ? json({ message: 'provider read failed' }, 503) : json({});
      }
      if (url.pathname === '/send/message') {
        providerTextSendCount++;
        providerTextSendBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        if (failTextBeforeAcceptance) {
          failTextBeforeAcceptance = false;
          throw new Error('simulated network failure before provider acceptance');
        }
        if (acceptThenTimeout) {
          acceptThenTimeout = false;
          const body = JSON.parse(String(init?.body)) as { phone: string; message: string };
          providerMessages.push({
            id: 'accepted-before-response-timeout',
            chat_jid: body.phone,
            content: body.message,
            timestamp: new Date().toISOString(),
            is_from_me: true,
            media_type: 'text',
          });
          throw new Error('simulated network timeout after GoWA accepted the send');
        }
        return failTextSend
          ? json({ message: 'provider send failed' }, textSendFailureStatus)
          : json({ message_id: 'sent-text-id' });
      }
      if (url.pathname === '/send/image') {
        providerImageSendCount++;
        const form = init?.body;
        providerImageMentions = form instanceof FormData ? form.getAll('mentions').map(String) : [];
        providerImageReplyIds.push(
          form instanceof FormData ? String(form.get('reply_message_id') ?? '') : ''
        );
        return json({ message_id: `sent-image-${providerImageSendCount}` });
      }
      if (url.pathname === '/send/video') {
        providerVideoSendCount++;
        const form = init?.body;
        providerVideoMentions = form instanceof FormData ? form.getAll('mentions').map(String) : [];
        return json({ message_id: `sent-video-${providerVideoSendCount}` });
      }
      if (url.pathname === '/send/audio') {
        providerAudioSendCount++;
        const form = init?.body;
        if (form instanceof FormData) {
          providerAudioSendFields = [...form.keys()];
          providerAudioCaption = String(form.get('caption') ?? '');
        }
        return json({ message_id: 'sent-audio-id' });
      }
      if (url.pathname === '/send/file') {
        providerFileSendCount++;
        const form = init?.body;
        if (form instanceof FormData) {
          providerFileSendFields = [...form.keys()];
          providerFileMentions = form.getAll('mentions').map(String);
          providerFileCaption = String(form.get('caption') ?? '');
        }
        return json({ message_id: `sent-file-${providerFileSendCount}` });
      }
      if (/^\/message\/.+\/forward$/u.test(url.pathname) && method === 'POST') {
        providerForwardRequests.push({
          sourceId: decodeURIComponent(
            url.pathname.slice('/message/'.length).replace(/\/forward$/u, '')
          ),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return json({ message_id: `forwarded-${providerForwardRequests.length}` });
      }
      if (/^\/message\/[^/]+\/reaction$/u.test(url.pathname) && method === 'POST') {
        providerReactionRequests.push({
          messageId: decodeURIComponent(
            url.pathname.slice('/message/'.length).replace(/\/reaction$/u, '')
          ),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return json({ message_id: `reaction-${providerReactionRequests.length}` });
      }
      if (/^\/message\/[^/]+\/(update|revoke)$/u.test(url.pathname) && method === 'POST') {
        const operation = url.pathname.endsWith('/update') ? 'update' : 'revoke';
        providerMessageMutationRequests.push({
          operation,
          messageId: decodeURIComponent(
            url.pathname.slice('/message/'.length).replace(/\/(update|revoke)$/u, '')
          ),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return json({ message_id: `mutated-${providerMessageMutationRequests.length}` });
      }
      if (/^\/devices\/moonwitness-company-\d+\/logout$/u.test(url.pathname)) return json({});
      if (/^\/message\/[^/]+\/download$/u.test(url.pathname))
        return json({
          file_path: '/statics/media/incoming.png',
          filename: providerDownloadFileName,
        });
      if (url.pathname === '/statics/media/incoming.png')
        return new Response(providerDownloadBytes, {
          headers: {
            'content-type': 'image/png',
            ...(providerDownloadDeclaredLength === null
              ? {}
              : { 'content-length': String(providerDownloadDeclaredLength) }),
          },
        });
      return json({ message: `Unexpected GoWA request: ${method} ${url.pathname}` }, 500);
    });
    vi.stubGlobal('fetch', mockFetch);

    app = Fastify();
    app.decorateRequest('auth', null);
    app.decorate('db', db);
    app.addHook('onRequest', async (request) => {
      if (request.headers.authorization === 'Bearer test')
        request.auth = {
          userId: Number(request.headers['x-test-user-id'] ?? 1),
          companyId:
            request.headers['x-test-company'] === 'none'
              ? undefined
              : request.headers['x-test-company'] === 'foreign'
                ? foreignCompanyId
                : typeof request.headers['x-test-company'] === 'string' &&
                    /^[1-9][0-9]*$/u.test(request.headers['x-test-company'])
                  ? Number(request.headers['x-test-company'])
                  : companyId,
          role: request.headers['x-test-role'] === 'user' ? 'user' : 'superadmin',
          groupPermissions: [],
        };
    });
    await app.register(rateLimit, { global: false });
    await app.register(whatsappRoutes, {
      attachmentStorage: storage,
      attachmentScanner,
      createVideoPoster: async () => {
        videoPosterCallCount++;
        return {
          bytes: await sharp({
            create: { width: 1, height: 1, channels: 3, background: '#ff0000' },
          })
            .jpeg()
            .toBuffer(),
          contentType: 'image/jpeg',
        };
      },
      fetchContactAvatar: async () => {
        avatarCdnFetchCount++;
        return new Response(pngFixture(), { headers: { 'content-type': 'image/png' } });
      },
    });
  });

  afterEach(async () => {
    await app.close();
    for (const table of [
      'outbox_events',
      'whatsapp_upload_tickets',
      'whatsapp_group_operations',
      'whatsapp_group_joins',
      'whatsapp_group_creations',
      'whatsapp_conversation_labels',
      'whatsapp_conversation_aliases',
      'whatsapp_conversation_reads',
      'whatsapp_internal_notes',
      'whatsapp_statuses',
      'whatsapp_messages',
      'whatsapp_conversations',
      'whatsapp_accounts',
      'whatsapp_labels',
      'audit_logs',
    ])
      await db(table).delete();
    if (loadFixtureCompanyIds.length)
      await db('companies').whereIn('id', loadFixtureCompanyIds).delete();
    loadFixtureCompanyIds = [];
    stored.clear();
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    if (previousGateway === undefined) delete process.env.WHATSAPP_GATEWAY_URL;
    else process.env.WHATSAPP_GATEWAY_URL = previousGateway;
    if (previousGatewayUsername === undefined) delete process.env.WHATSAPP_GATEWAY_USERNAME;
    else process.env.WHATSAPP_GATEWAY_USERNAME = previousGatewayUsername;
    if (previousGatewayPassword === undefined) delete process.env.WHATSAPP_GATEWAY_PASSWORD;
    else process.env.WHATSAPP_GATEWAY_PASSWORD = previousGatewayPassword;
    if (previousWebhookUrl === undefined) delete process.env.WHATSAPP_WEBHOOK_URL;
    else process.env.WHATSAPP_WEBHOOK_URL = previousWebhookUrl;
    if (previousWebhookSecret === undefined) delete process.env.WHATSAPP_WEBHOOK_SECRET;
    else process.env.WHATSAPP_WEBHOOK_SECRET = previousWebhookSecret;
    if (postgres) await db.raw(`DROP SCHEMA "${schema}" CASCADE`);
    await db.destroy();
  });

  async function connectAndMarkReady() {
    const connected = await app.inject({
      method: 'POST',
      url: '/whatsapp/connect',
      headers: { authorization: 'Bearer test' },
      payload: { company_id: companyId + 1000, device_id: 'untrusted-device' },
    });
    expect(connected.statusCode).toBe(202);
    providerConnected = true;
    await db('whatsapp_accounts')
      .where({ id: connected.json().data.id })
      .update({ status: 'connected' });
    return connected.json().data.id as number;
  }

  async function createFailingUpdateTrigger(
    name: string,
    table: string,
    column: string,
    message: string,
    condition?: string
  ) {
    if (postgres) {
      const functionName = `${name}_function`;
      const action = condition
        ? `IF ${condition} THEN RAISE EXCEPTION '${message}'; END IF;`
        : `RAISE EXCEPTION '${message}';`;
      await db.raw(
        `CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${action} RETURN NEW; END; $$`
      );
      await db.raw(
        `CREATE TRIGGER ${name} BEFORE UPDATE OF ${column} ON ${table} FOR EACH ROW EXECUTE FUNCTION ${functionName}()`
      );
      return;
    }
    await db.raw(
      `CREATE TRIGGER ${name} BEFORE UPDATE OF ${column} ON ${table}${condition ? ` WHEN ${condition}` : ''} BEGIN SELECT RAISE(ABORT, '${message}'); END;`
    );
  }

  async function dropFailingUpdateTrigger(name: string, table: string) {
    if (postgres) {
      await db.raw(`DROP TRIGGER ${name} ON ${table}`);
      await db.raw(`DROP FUNCTION ${name}_function()`);
      return;
    }
    await db.raw(`DROP TRIGGER ${name}`);
  }

  it('creates a company-scoped group idempotently and keeps ambiguous provider results from being retried blindly', async () => {
    const accountId = await connectAndMarkReady();
    const idempotencyKey = randomUUID();
    const headers = {
      authorization: 'Bearer test',
      'idempotency-key': idempotencyKey,
      'x-test-user-id': '10',
    };
    const created = await app.inject({
      method: 'POST',
      url: '/whatsapp/groups',
      headers: { ...headers, 'x-test-user-id': '11' },
      payload: {
        title: 'Project team',
        participants: ['+62 811-1122-333', '628222333444'],
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().data).toMatchObject({
      company_id: companyId,
      account_id: accountId,
      jid: '120363123456789@g.us',
      name: 'Project team',
      group_participant_count: 3,
    });
    expect(Boolean(created.json().data.is_group)).toBe(true);
    expect(providerGroupCreateRequests).toEqual([
      { title: 'Project team', participants: ['628111122333', '628222333444'] },
    ]);
    expect(
      await db('audit_logs').where({ model: 'whatsapp.conversation', operation: 'group_create' })
    ).toHaveLength(1);

    const replayed = await app.inject({
      method: 'POST',
      url: '/whatsapp/groups',
      headers: { ...headers, 'x-test-user-id': '12' },
      payload: { title: 'Project team', participants: ['+628111122333', '+628222333444'] },
    });
    expect(replayed.statusCode).toBe(200);
    expect(replayed.json()).toMatchObject({ replayed: true, data: { id: created.json().data.id } });
    expect(providerGroupCreateRequests).toHaveLength(1);

    const concurrentKey = randomUUID();
    const concurrentRequests = await Promise.all(
      ['17', '18'].map((userId) =>
        app.inject({
          method: 'POST',
          url: '/whatsapp/groups',
          headers: {
            authorization: 'Bearer test',
            'idempotency-key': concurrentKey,
            'x-test-user-id': userId,
          },
          payload: { title: 'Concurrent team', participants: ['628111122333'] },
        })
      )
    );
    const concurrentStatuses = concurrentRequests.map((response) => response.statusCode);
    expect(concurrentStatuses).toContain(201);
    expect(
      concurrentStatuses.every((status) => status === 200 || status === 201 || status === 409)
    ).toBeTruthy();
    expect(providerGroupCreateRequests).toHaveLength(2);

    const keyReuse = await app.inject({
      method: 'POST',
      url: '/whatsapp/groups',
      headers,
      payload: { title: 'Different group', participants: ['628111122333'] },
    });
    expect(keyReuse.statusCode).toBe(409);

    const foreign = await app.inject({
      method: 'POST',
      url: '/whatsapp/groups',
      headers: { ...headers, 'x-test-company': 'foreign', 'x-test-user-id': '10' },
      payload: { title: 'Project team', participants: ['628111122333'] },
    });
    expect(foreign.statusCode).toBe(409);
    expect(providerGroupCreateRequests).toHaveLength(2);

    const invalid = await app.inject({
      method: 'POST',
      url: '/whatsapp/groups',
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': randomUUID(),
        'x-test-user-id': '13',
      },
      payload: { title: 'Bad group', participants: ['628111122333', '+62 811-1122-333'] },
    });
    expect(invalid.statusCode).toBe(400);

    const userDenied = await app.inject({
      method: 'POST',
      url: '/whatsapp/groups',
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': randomUUID(),
        'x-test-role': 'user',
        'x-test-user-id': '14',
      },
      payload: { title: 'User group', participants: ['628111122333'] },
    });
    expect(userDenied.statusCode).toBe(403);

    providerGroupCreateFailureStatus = 503;
    const ambiguousKey = randomUUID();
    const ambiguous = await app.inject({
      method: 'POST',
      url: '/whatsapp/groups',
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': ambiguousKey,
        'x-test-user-id': '15',
      },
      payload: { title: 'Ambiguous group', participants: ['628111122333'] },
    });
    expect(ambiguous.statusCode).toBe(502);
    expect(ambiguous.json().error).toContain('could not be confirmed');
    const ambiguousRow = await db('whatsapp_group_creations')
      .where({ company_id: companyId })
      .orderBy('id', 'desc')
      .first();
    expect(ambiguousRow.status).toBe('unknown');
    const retryAmbiguous = await app.inject({
      method: 'POST',
      url: '/whatsapp/groups',
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': ambiguousKey,
        'x-test-user-id': '16',
      },
      payload: { title: 'Ambiguous group', participants: ['628111122333'] },
    });
    expect(retryAmbiguous.statusCode).toBe(409);
    expect(providerGroupCreateRequests).toHaveLength(3);
  });

  it('reconciles a provider-confirmed group after local projection failure without creating another provider group', async () => {
    await connectAndMarkReady();
    const triggerName = `fail_group_insert_${randomUUID().replaceAll('-', '')}`;
    const functionName = `${triggerName}_function`;
    if (postgres) {
      await db.raw(
        `CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated conversation projection failure'; END; $$`
      );
      await db.raw(
        `CREATE TRIGGER ${triggerName} BEFORE INSERT ON whatsapp_conversations FOR EACH ROW EXECUTE FUNCTION ${functionName}()`
      );
    } else {
      await db.raw(
        `CREATE TRIGGER ${triggerName} BEFORE INSERT ON whatsapp_conversations BEGIN SELECT RAISE(ABORT, 'simulated conversation projection failure'); END;`
      );
    }

    const idempotencyKey = randomUUID();
    const request = {
      method: 'POST' as const,
      url: '/whatsapp/groups',
      headers: { authorization: 'Bearer test', 'idempotency-key': idempotencyKey },
      payload: { title: 'Projection recovery', participants: ['628111122333'] },
    };
    try {
      const first = await app.inject(request);
      expect(first.statusCode).toBe(502);
      expect(providerGroupCreateRequests).toHaveLength(1);
      const saved = await db('whatsapp_group_creations').first();
      expect(saved).toMatchObject({ status: 'unknown', group_jid: '120363123456789@g.us' });
      expect(
        await db('audit_logs').where({
          model: 'whatsapp.group.creation',
          operation: 'group_create_unknown',
        })
      ).toHaveLength(1);
    } finally {
      if (postgres) {
        await db.raw(`DROP TRIGGER ${triggerName} ON whatsapp_conversations`);
        await db.raw(`DROP FUNCTION ${functionName}()`);
      } else {
        await db.raw(`DROP TRIGGER ${triggerName}`);
      }
    }

    const recovered = await app.inject(request);
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json()).toMatchObject({
      success: true,
      replayed: true,
      data: { jid: '120363123456789@g.us', name: 'Projection recovery' },
    });
    expect(providerGroupCreateRequests).toHaveLength(1);
    expect((await db('whatsapp_group_creations').first()).status).toBe('completed');
  });

  it('syncs group metadata and participants within the active company and serves stale cache on provider failure', async () => {
    const [account] = await db('whatsapp_accounts')
      .insert({
        company_id: companyId,
        status: 'connected',
        gateway_device_id: `moonwitness-company-${companyId}`,
      })
      .returning(['id']);
    const [group] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: account.id,
        jid: '120363000000001@g.us',
        name: 'Old group name',
        is_group: true,
        unread_count: 0,
      })
      .returning(['id']);
    const path = `/whatsapp/conversations/${group.id}/group`;
    const response = await app.inject({
      method: 'GET',
      url: path,
      headers: { authorization: 'Bearer test' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toMatchObject({
      name: 'Project Group',
      topic: 'Project updates',
      participant_count: 2,
      is_locked: false,
      is_announce: false,
      is_ephemeral: true,
      stale: false,
      avatar_available: true,
      participants: [
        { jid: '628111111111@s.whatsapp.net', display_name: 'Rani', is_admin: true },
        { jid: '987654321@lid', display_name: 'Anonymous member' },
      ],
    });
    const [saved] = await db('whatsapp_conversations')
      .where({ company_id: companyId, id: group.id })
      .select('name', 'group_topic', 'group_participant_count', 'group_participants_json');
    expect(saved).toMatchObject({
      name: 'Project Group',
      group_topic: 'Project updates',
      group_participant_count: 2,
    });
    expect(JSON.parse(saved.group_participants_json)).toHaveLength(2);

    groupMetadataFails = true;
    const stale = await app.inject({
      method: 'GET',
      url: path,
      headers: { authorization: 'Bearer test' },
    });
    expect(stale.statusCode).toBe(200);
    expect(stale.json().data).toMatchObject({ name: 'Project Group', stale: true });

    const foreign = await app.inject({
      method: 'GET',
      url: path,
      headers: { authorization: 'Bearer test', 'x-test-company': 'foreign' },
    });
    expect(foreign.statusCode).toBe(404);
  });

  it('caps large group snapshots and preserves JID, role, and renamed group metadata', async () => {
    const [account] = await db('whatsapp_accounts')
      .insert({
        company_id: companyId,
        status: 'connected',
        gateway_device_id: `moonwitness-company-${companyId}`,
      })
      .returning(['id']);
    const [group] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: account.id,
        jid: '120363000000019@g.us',
        name: 'Old group identity',
        is_group: true,
        unread_count: 0,
      })
      .returning(['id']);
    providerGroupInfo = {
      name: 'Renamed large group',
      topic: 'Large group topic',
      participant_count: 2401,
    };
    providerGroupParticipants = Array.from({ length: 2401 }, (_, index) => ({
      jid: index === 1 ? '99112233@lid' : `${628000000000 + index}@s.whatsapp.net`,
      phone_number: index === 1 ? undefined : `${628000000000 + index}@s.whatsapp.net`,
      display_name: `Member ${index + 1}`,
      is_admin: index === 0,
      is_super_admin: index === 0,
    }));
    const response = await app.inject({
      method: 'GET',
      url: `/whatsapp/conversations/${group.id}/group`,
      headers: { authorization: 'Bearer test' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toMatchObject({
      name: 'Renamed large group',
      participant_count: 2401,
      stale: false,
    });
    expect(response.json().data.participants.slice(0, 2)).toMatchObject([
      { jid: '628000000000@s.whatsapp.net', is_admin: true, is_super_admin: true },
      { jid: '99112233@lid', phone_number: null, is_admin: false },
    ]);
    expect(response.json().data.participants).toHaveLength(2000);
    const saved = await db('whatsapp_conversations').where({ id: group.id }).first();
    expect(saved.name).toBe('Renamed large group');
    expect(JSON.parse(saved.group_participants_json)).toHaveLength(2000);
  });

  it('exposes only supported group settings and updates them within the active company', async () => {
    const [account] = await db('whatsapp_accounts')
      .insert({
        company_id: companyId,
        status: 'connected',
        gateway_device_id: `moonwitness-company-${companyId}`,
      })
      .returning(['id']);
    const [group] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: account.id,
        jid: '120363000000018@g.us',
        name: 'Settings group',
        is_group: true,
        unread_count: 0,
      })
      .returning(['id']);
    const url = `/whatsapp/conversations/${group.id}/group/settings`;
    const locked = await app.inject({
      method: 'POST',
      url,
      headers: { authorization: 'Bearer test' },
      payload: { setting: 'locked', enabled: true },
    });
    expect(locked.statusCode).toBe(200);
    expect(providerGroupSettingRequests).toContainEqual({
      path: '/group/locked',
      body: { group_id: '120363000000018@g.us', locked: true },
    });
    expect(
      (await db('whatsapp_conversations').where({ id: group.id }).first()).group_is_locked
    ).toBeTruthy();

    const announce = await app.inject({
      method: 'POST',
      url,
      headers: { authorization: 'Bearer test' },
      payload: { setting: 'announce', enabled: true },
    });
    expect(announce.statusCode).toBe(200);
    expect(providerGroupSettingRequests.at(-1)).toEqual({
      path: '/group/announce',
      body: { group_id: '120363000000018@g.us', announce: true },
    });
    expect(
      (await db('whatsapp_conversations').where({ id: group.id }).first()).group_is_announce
    ).toBeTruthy();

    const invalid = await app.inject({
      method: 'POST',
      url,
      headers: { authorization: 'Bearer test' },
      payload: { setting: 'ephemeral', enabled: true },
    });
    expect(invalid.statusCode).toBe(400);

    const foreign = await app.inject({
      method: 'POST',
      url,
      headers: { authorization: 'Bearer test', 'x-test-company': 'foreign' },
      payload: { setting: 'locked', enabled: false },
    });
    expect(foreign.statusCode).toBe(404);
    expect(providerGroupSettingRequests).toHaveLength(2);

    providerGroupSettingStatus = 503;
    const failed = await app.inject({
      method: 'POST',
      url,
      headers: { authorization: 'Bearer test' },
      payload: { setting: 'locked', enabled: false },
    });
    expect(failed.statusCode).toBe(502);
    expect(
      (await db('whatsapp_conversations').where({ id: group.id }).first()).group_is_locked
    ).toBeTruthy();
  });

  it('manages group participants with company scope and durable idempotency', async () => {
    const [account] = await db('whatsapp_accounts')
      .insert({
        company_id: companyId,
        status: 'connected',
        gateway_device_id: `moonwitness-company-${companyId}`,
      })
      .returning(['id']);
    const [group] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: account.id,
        jid: '120363000000002@g.us',
        name: 'Managed group',
        is_group: true,
        unread_count: 0,
      })
      .returning(['id']);
    const url = `/whatsapp/conversations/${group.id}/group/participants/add`;
    const headers = {
      authorization: 'Bearer test',
      'idempotency-key': 'group-add-participants-001',
    };
    const body = { participants: ['+628111222333'] };
    const denied = await app.inject({
      method: 'POST',
      url,
      headers: { ...headers, 'x-test-role': 'user' },
      payload: body,
    });
    expect(denied.statusCode).toBe(403);
    const foreign = await app.inject({
      method: 'POST',
      url,
      headers: {
        ...headers,
        'idempotency-key': 'foreign-group-operation-01',
        'x-test-company': 'foreign',
      },
      payload: body,
    });
    expect(foreign.statusCode).toBe(404);
    expect(providerGroupActionRequests).toHaveLength(0);
    const added = await app.inject({ method: 'POST', url, headers, payload: body });
    expect(added.statusCode).toBe(200);
    expect(added.json()).toMatchObject({
      success: true,
      data: { status: 'completed', results: [{ participant: '628111222333@s.whatsapp.net' }] },
    });
    expect(providerGroupActionRequests).toEqual([
      {
        path: '/group/participants',
        body: { group_id: '120363000000002@g.us', participants: ['628111222333'] },
      },
    ]);
    expect((await db('whatsapp_group_operations').first()).status).toBe('completed');

    const replayed = await app.inject({ method: 'POST', url, headers, payload: body });
    expect(replayed.statusCode).toBe(200);
    expect(replayed.json().replayed).toBe(true);
    expect(providerGroupActionRequests).toHaveLength(1);

    const reusedKey = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${group.id}/group/participants/promote`,
      headers,
      payload: body,
    });
    expect(reusedKey.statusCode).toBe(409);
    expect(providerGroupActionRequests).toHaveLength(1);

    providerGroupActionStatus = 503;
    const unknown = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${group.id}/group/participants/remove`,
      headers: { ...headers, 'idempotency-key': 'group-remove-participant-02' },
      payload: body,
    });
    expect(unknown.statusCode).toBe(502);
    expect((await db('whatsapp_group_operations').where({ status: 'unknown' })).length).toBe(1);
    const blindRetry = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${group.id}/group/participants/remove`,
      headers: { ...headers, 'idempotency-key': 'group-remove-participant-03' },
      payload: body,
    });
    expect(blindRetry.statusCode).toBe(409);
    expect(providerGroupActionRequests).toHaveLength(2);
    const refreshed = await app.inject({
      method: 'GET',
      url: `/whatsapp/conversations/${group.id}/group`,
      headers: { authorization: 'Bearer test' },
    });
    expect(refreshed.statusCode).toBe(200);
    expect((await db('whatsapp_group_operations').where({ status: 'unknown' })).length).toBe(0);
    expect(providerGroupActionRequests).toHaveLength(2);

    const inviteUrl = `/whatsapp/conversations/${group.id}/group/invite-link`;
    const inviteDenied = await app.inject({
      method: 'GET',
      url: inviteUrl,
      headers: { authorization: 'Bearer test', 'x-test-role': 'user' },
    });
    expect(inviteDenied.statusCode).toBe(403);
    const foreignInvite = await app.inject({
      method: 'GET',
      url: inviteUrl,
      headers: { authorization: 'Bearer test', 'x-test-company': 'foreign' },
    });
    expect(foreignInvite.statusCode).toBe(404);
    expect(providerGroupInviteRequests).toHaveLength(0);
    const invite = await app.inject({
      method: 'GET',
      url: inviteUrl,
      headers: { authorization: 'Bearer test' },
    });
    expect(invite.statusCode).toBe(200);
    expect(invite.json().data.invite_link).toBe(providerGroupInviteLink);
    expect(providerGroupInviteRequests[0]?.searchParams.get('group_id')).toBe(
      '120363000000002@g.us'
    );
    const reset = await app.inject({
      method: 'POST',
      url: `${inviteUrl}/reset`,
      headers: { authorization: 'Bearer test' },
    });
    expect(reset.statusCode).toBe(200);
    expect(providerGroupInviteRequests[1]?.searchParams.get('reset')).toBe('true');
    providerGroupInviteLink = 'https://evil.example/AbCdEfGh12345678';
    const invalidInvite = await app.inject({
      method: 'GET',
      url: inviteUrl,
      headers: { authorization: 'Bearer test' },
    });
    expect(invalidInvite.statusCode).toBe(502);

    const leaveUrl = `/whatsapp/conversations/${group.id}/group/leave`;
    const leaveHeaders = {
      authorization: 'Bearer test',
      'idempotency-key': 'leave-this-group-001',
    };
    const leaveDenied = await app.inject({
      method: 'POST',
      url: leaveUrl,
      headers: { ...leaveHeaders, 'x-test-role': 'user' },
    });
    expect(leaveDenied.statusCode).toBe(403);
    const leaveForeign = await app.inject({
      method: 'POST',
      url: leaveUrl,
      headers: { ...leaveHeaders, 'x-test-company': 'foreign' },
    });
    expect(leaveForeign.statusCode).toBe(404);
    const left = await app.inject({ method: 'POST', url: leaveUrl, headers: leaveHeaders });
    expect(left.statusCode).toBe(200);
    expect(left.json().data.left).toBe(true);
    expect(providerGroupLeaveRequests).toEqual([{ group_id: '120363000000002@g.us' }]);
    expect(
      Boolean((await db('whatsapp_conversations').where({ id: group.id }).first()).is_archived)
    ).toBe(true);
    const leaveReplay = await app.inject({
      method: 'POST',
      url: leaveUrl,
      headers: leaveHeaders,
    });
    expect(leaveReplay.statusCode).toBe(200);
    expect(leaveReplay.json().replayed).toBe(true);
    expect(providerGroupLeaveRequests).toHaveLength(1);

    const [secondGroup] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: account.id,
        jid: '120363000000003@g.us',
        name: 'Uncertain leave group',
        is_group: true,
        unread_count: 0,
      })
      .returning(['id']);
    providerGroupLeaveStatus = 503;
    const uncertainLeave = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${secondGroup.id}/group/leave`,
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': 'leave-uncertain-group-1',
      },
    });
    expect(uncertainLeave.statusCode).toBe(502);
    const blockedByLeave = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${secondGroup.id}/group/participants/add`,
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': 'add-after-unknown-leave-1',
      },
      payload: { participants: ['+6281198765432'] },
    });
    expect(blockedByLeave.statusCode).toBe(409);
    providerGroupMetadataStatus = 404;
    const leaveCheck = await app.inject({
      method: 'GET',
      url: `/whatsapp/conversations/${secondGroup.id}/group`,
      headers: { authorization: 'Bearer test' },
    });
    expect(leaveCheck.statusCode).toBe(200);
    expect(leaveCheck.json().data.left).toBe(true);
    expect(leaveCheck.json().data.pending_operation).toBe(false);
    expect(
      (
        await db('whatsapp_group_operations')
          .where({
            conversation_id: secondGroup.id,
            action: 'leave',
          })
          .first()
      ).status
    ).toBe('completed');
  });

  it('previews and joins invite links with durable retry reconciliation', async () => {
    const accountId = await connectAndMarkReady();
    const previewUrl = '/whatsapp/groups/invite-preview';
    const link = 'https://chat.whatsapp.com/AbCdEfGh12345678';
    const invalidPreview = await app.inject({
      method: 'POST',
      url: previewUrl,
      headers: { authorization: 'Bearer test' },
      payload: { link: 'https://evil.example/AbCdEfGh12345678' },
    });
    expect(invalidPreview.statusCode).toBe(400);
    const deniedPreview = await app.inject({
      method: 'POST',
      url: previewUrl,
      headers: { authorization: 'Bearer test', 'x-test-role': 'user' },
      payload: { link },
    });
    expect(deniedPreview.statusCode).toBe(403);
    const preview = await app.inject({
      method: 'POST',
      url: previewUrl,
      headers: { authorization: 'Bearer test' },
      payload: { link },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().data).toEqual({
      name: 'Joined by invite',
      topic: 'Invite preview topic',
      participant_count: 8,
    });
    expect(providerGroupInvitePreviewRequests[0]?.searchParams.get('link')).toBe(link);

    const joinUrl = '/whatsapp/groups/join';
    const headers = {
      authorization: 'Bearer test',
      'idempotency-key': 'join-whatsapp-group-001',
    };
    const missingKey = await app.inject({
      method: 'POST',
      url: joinUrl,
      headers: { authorization: 'Bearer test' },
      payload: { link },
    });
    expect(missingKey.statusCode).toBe(400);
    const joined = await app.inject({ method: 'POST', url: joinUrl, headers, payload: { link } });
    expect(joined.statusCode).toBe(201);
    expect(joined.json().data).toMatchObject({
      company_id: companyId,
      account_id: accountId,
      jid: '120363000000004@g.us',
      name: 'Joined by invite',
      is_group: true,
    });
    expect(providerGroupJoinRequests).toEqual([{ link }]);
    const joinReplay = await app.inject({
      method: 'POST',
      url: joinUrl,
      headers,
      payload: { link },
    });
    expect(joinReplay.statusCode).toBe(200);
    expect(joinReplay.json().replayed).toBe(true);
    expect(providerGroupJoinRequests).toHaveLength(1);

    providerGroupJoinStatus = 503;
    const uncertainKey = 'join-whatsapp-group-002';
    const uncertain = await app.inject({
      method: 'POST',
      url: joinUrl,
      headers: { authorization: 'Bearer test', 'idempotency-key': uncertainKey },
      payload: { link: `${link} ` },
    });
    expect(uncertain.statusCode).toBe(502);
    providerGroupJoinStatus = null;
    const recovered = await app.inject({
      method: 'POST',
      url: joinUrl,
      headers: { authorization: 'Bearer test', 'idempotency-key': uncertainKey },
      payload: { link },
    });
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json().replayed).toBe(true);
    expect(providerGroupJoinRequests).toHaveLength(2);
  });

  it('proxies, caches, refreshes, and company-scopes group avatars via the community avatar contract', async () => {
    const accountId = await connectAndMarkReady();
    const [group] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '120363000000022@g.us',
        name: 'Avatar group',
        is_group: true,
        unread_count: 0,
      })
      .returning(['id']);
    const path = `/whatsapp/conversations/${group.id}/group/avatar`;
    const first = await app.inject({
      method: 'GET',
      url: path,
      headers: { authorization: 'Bearer test' },
    });
    expect(first.statusCode).toBe(200);
    expect(Buffer.from(first.rawPayload)).toEqual(pngFixture());
    expect(providerAvatarRequests.at(-1)?.searchParams.get('phone')).toBe('120363000000022@g.us');
    expect(providerAvatarRequests.at(-1)?.searchParams.get('is_community')).toBe('true');
    const [saved] = await db('whatsapp_conversations')
      .where({ company_id: companyId, id: group.id })
      .select('group_avatar_key', 'group_avatar_picture_id');
    expect(saved).toMatchObject({
      group_avatar_picture_id: 'avatar-1',
      group_avatar_key: expect.any(String),
    });
    expect(stored.has(saved.group_avatar_key)).toBe(true);
    const cdnFetches = avatarCdnFetchCount;
    const cached = await app.inject({
      method: 'GET',
      url: path,
      headers: { authorization: 'Bearer test' },
    });
    expect(cached.statusCode).toBe(200);
    expect(Buffer.from(cached.rawPayload)).toEqual(pngFixture());
    expect(avatarCdnFetchCount).toBe(cdnFetches);

    providerAvatarId = 'group-avatar-2';
    providerAvatarUrl = 'https://pps.whatsapp.net/group-avatar-2.png';
    const refreshed = await app.inject({
      method: 'GET',
      url: path,
      headers: { authorization: 'Bearer test' },
    });
    expect(refreshed.statusCode).toBe(200);
    const [rotated] = await db('whatsapp_conversations')
      .where({ company_id: companyId, id: group.id })
      .select('group_avatar_key', 'group_avatar_picture_id');
    expect(rotated.group_avatar_picture_id).toBe('group-avatar-2');
    expect(rotated.group_avatar_key).not.toBe(saved.group_avatar_key);
    expect(stored.has(saved.group_avatar_key)).toBe(false);

    const foreign = await app.inject({
      method: 'GET',
      url: path,
      headers: { authorization: 'Bearer test', 'x-test-company': 'foreign' },
    });
    expect(foreign.statusCode).toBe(404);
    profileRequestsFail = true;
    const stale = await app.inject({
      method: 'GET',
      url: path,
      headers: { authorization: 'Bearer test' },
    });
    expect(stale.statusCode).toBe(200);
    expect(Buffer.from(stale.rawPayload)).toEqual(pngFixture());
    profileRequestsFail = false;
  });

  it('returns company-scoped GoWA contact profile and proxies validated avatar bytes', async () => {
    const accountId = await connectAndMarkReady();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111222333@s.whatsapp.net',
        name: 'Saved Contact',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const path = `/whatsapp/conversations/${conversation.id}/contact`;
    const profile = await app.inject({
      method: 'GET',
      url: path,
      headers: { authorization: 'Bearer test' },
    });
    expect(profile.statusCode).toBe(200);
    expect(profile.json().data).toMatchObject({
      name: 'Saved Contact',
      phone_number: '628111222333',
      verified_name: 'Verified Contact',
      status: 'Available for work',
      picture_id: 'avatar-1',
      avatar_available: true,
    });
    const [savedProfile] = await db('whatsapp_conversations')
      .where({ id: conversation.id, company_id: companyId })
      .select(
        'contact_verified_name',
        'contact_status',
        'contact_picture_id',
        'contact_profile_synced_at'
      );
    expect(savedProfile).toMatchObject({
      contact_verified_name: 'Verified Contact',
      contact_status: 'Available for work',
      contact_picture_id: 'avatar-1',
    });
    expect(savedProfile.contact_profile_synced_at).toBeTruthy();
    const avatar = await app.inject({
      method: 'GET',
      url: `${path}/avatar`,
      headers: { authorization: 'Bearer test' },
    });
    expect(avatar.statusCode).toBe(200);
    expect(avatar.headers).toMatchObject({
      'content-type': 'image/png',
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, max-age=300',
    });
    expect(Buffer.from(avatar.rawPayload)).toEqual(pngFixture());
    expect(avatarCdnFetchCount).toBe(1);
    const [savedAvatar] = await db('whatsapp_conversations')
      .where({ id: conversation.id, company_id: companyId })
      .select('contact_avatar_key', 'contact_avatar_picture_id');
    expect(savedAvatar).toMatchObject({
      contact_avatar_picture_id: 'avatar-1',
      contact_avatar_key: expect.any(String),
    });
    expect(stored.has(savedAvatar.contact_avatar_key)).toBe(true);
    const cachedAvatar = await app.inject({
      method: 'GET',
      url: `${path}/avatar`,
      headers: { authorization: 'Bearer test' },
    });
    expect(cachedAvatar.statusCode).toBe(200);
    expect(Buffer.from(cachedAvatar.rawPayload)).toEqual(pngFixture());
    expect(avatarCdnFetchCount).toBe(1);

    providerAvatarId = 'avatar-2';
    providerAvatarUrl = 'https://pps.whatsapp.net/avatar-2.png';
    const updatedAvatar = await app.inject({
      method: 'GET',
      url: `${path}/avatar`,
      headers: { authorization: 'Bearer test' },
    });
    expect(updatedAvatar.statusCode).toBe(200);
    expect(avatarCdnFetchCount).toBe(2);
    const [refreshedAvatar] = await db('whatsapp_conversations')
      .where({ id: conversation.id, company_id: companyId })
      .select('contact_avatar_key', 'contact_avatar_picture_id');
    expect(refreshedAvatar.contact_avatar_picture_id).toBe('avatar-2');
    expect(refreshedAvatar.contact_avatar_key).not.toBe(savedAvatar.contact_avatar_key);
    expect(stored.has(savedAvatar.contact_avatar_key)).toBe(false);

    profileRequestsFail = true;
    const staleProfile = await app.inject({
      method: 'GET',
      url: path,
      headers: { authorization: 'Bearer test' },
    });
    expect(staleProfile.statusCode).toBe(200);
    expect(staleProfile.json().data).toMatchObject({
      verified_name: 'Verified Contact',
      status: 'Available for work',
      picture_id: 'avatar-2',
      synced_at: savedProfile.contact_profile_synced_at,
    });
    const staleAvatar = await app.inject({
      method: 'GET',
      url: `${path}/avatar`,
      headers: { authorization: 'Bearer test' },
    });
    expect(staleAvatar.statusCode).toBe(200);
    expect(Buffer.from(staleAvatar.rawPayload)).toEqual(pngFixture());
    expect(avatarCdnFetchCount).toBe(2);
    profileRequestsFail = false;

    providerAvatarUrl = 'https://pps.whatsapp.net.evil.example/avatar.png';
    providerAvatarId = 'avatar-3';
    const rejectedAvatar = await app.inject({
      method: 'GET',
      url: `${path}/avatar`,
      headers: { authorization: 'Bearer test' },
    });
    expect(rejectedAvatar.statusCode).toBe(404);
    expect(avatarCdnFetchCount).toBe(2);
    expect(await db('audit_logs').where({ operation: 'contact_avatar_access' })).toHaveLength(4);

    const foreign = await app.inject({
      method: 'GET',
      url: `/whatsapp/conversations/${conversation.id}/contact`,
      headers: { authorization: 'Bearer test', 'x-test-company': 'foreign' },
    });
    expect(foreign.statusCode).toBe(404);
  });

  it('validates international phone syntax and reports GoWA registration without leaking tenant data', async () => {
    await connectAndMarkReady();
    const invalid = await app.inject({
      method: 'POST',
      url: '/whatsapp/contacts/check',
      headers: { authorization: 'Bearer test' },
      payload: { phone: '+1 234 567' },
    });
    expect(invalid.statusCode).toBe(400);
    expect(phoneCheckRequests).toHaveLength(0);
    const invalidCountryCode = await app.inject({
      method: 'POST',
      url: '/whatsapp/contacts/check',
      headers: { authorization: 'Bearer test' },
      payload: { phone: '+999123456789' },
    });
    expect(invalidCountryCode.statusCode).toBe(400);
    expect(phoneCheckRequests).toHaveLength(0);

    const checked = await app.inject({
      method: 'POST',
      url: '/whatsapp/contacts/check',
      headers: { authorization: 'Bearer test' },
      payload: { phone: '+62 (858) 9342-9926' },
    });
    expect(checked.statusCode).toBe(200);
    expect(checked.json().data).toEqual({ phone: '+6285893429926', is_on_whatsapp: true });
    expect(phoneCheckRequests[0]?.searchParams.get('phone')).toBe('6285893429926');

    phoneCheckResult = false;
    const notRegistered = await app.inject({
      method: 'POST',
      url: '/whatsapp/contacts/check',
      headers: { authorization: 'Bearer test' },
      payload: { phone: '6285893429926' },
    });
    expect(notRegistered.statusCode).toBe(200);
    expect(notRegistered.json().data.is_on_whatsapp).toBe(false);

    phoneCheckResult = null;
    const unknown = await app.inject({
      method: 'POST',
      url: '/whatsapp/contacts/check',
      headers: { authorization: 'Bearer test' },
      payload: { phone: '6285893429926' },
    });
    expect(unknown.statusCode).toBe(502);

    const foreign = await app.inject({
      method: 'POST',
      url: '/whatsapp/contacts/check',
      headers: { authorization: 'Bearer test', 'x-test-company': 'foreign' },
      payload: { phone: '6285893429926' },
    });
    expect(foreign.statusCode).toBe(409);
  });

  it('requires an authenticated active company and creates a stable GoWA device with a proxied QR', async () => {
    expect((await app.inject({ method: 'GET', url: '/whatsapp/account' })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/whatsapp/connect',
          headers: { authorization: 'Bearer test', 'x-test-company': 'none' },
        })
      ).statusCode
    ).toBe(403);

    const connected = await app.inject({
      method: 'POST',
      url: '/whatsapp/connect',
      headers: { authorization: 'Bearer test' },
      payload: { company_id: companyId + 1000, device_id: 'untrusted-device' },
    });
    expect(connected.statusCode).toBe(202);
    expect(connected.json().data.status).toBe('qr');
    expect(
      Number(
        await db('whatsapp_accounts')
          .count({ count: '*' })
          .first()
          .then((r) => r?.count)
      )
    ).toBe(1);

    const account = await app.inject({
      method: 'GET',
      url: '/whatsapp/account',
      headers: { authorization: 'Bearer test' },
    });
    expect(account.headers['cache-control']).toBe('no-store');
    expect(account.json().data).toMatchObject({
      status: 'qr',
      qr_code: 'data:image/png;base64,cXItaW1hZ2U=',
    });
    expect(account.json().data).not.toHaveProperty('gateway_device_id');
    expect(
      (await db('whatsapp_accounts').where({ company_id: companyId }).first()).gateway_device_id
    ).toBe(`moonwitness-company-${companyId}`);
    const foreign = await app.inject({
      method: 'GET',
      url: '/whatsapp/account',
      headers: { authorization: 'Bearer test', 'x-test-company': 'foreign' },
    });
    expect(foreign.json().data).toMatchObject({ status: 'disconnected' });

    providerConnected = true;
    const connectedAlready = await app.inject({
      method: 'POST',
      url: '/whatsapp/connect',
      headers: { authorization: 'Bearer test' },
      payload: {},
    });
    expect(connectedAlready.statusCode).toBe(200);
    expect(connectedAlready.json().data.status).toBe('connected');
    expect(
      Number(
        await db('whatsapp_accounts')
          .count({ count: '*' })
          .first()
          .then((r) => r?.count)
      )
    ).toBe(1);
  });

  it('keeps a scannable QR visible while GoWA status checks are temporarily unavailable', async () => {
    const connected = await app.inject({
      method: 'POST',
      url: '/whatsapp/connect',
      headers: { authorization: 'Bearer test' },
      payload: {},
    });
    expect(connected.statusCode).toBe(202);
    providerStatusUnavailable = true;

    const account = await app.inject({
      method: 'GET',
      url: '/whatsapp/account',
      headers: { authorization: 'Bearer test' },
    });
    expect(account.json().data).toMatchObject({
      status: 'qr',
      qr_code: 'data:image/png;base64,cXItaW1hZ2U=',
      last_error: null,
    });
    await expect(
      db('whatsapp_accounts').where({ company_id: companyId }).first()
    ).resolves.toMatchObject({
      status: 'qr',
      last_error: null,
    });
  });

  it('recovers the same linked account after disconnecting, reconnecting, and a gateway outage', async () => {
    const headers = { authorization: 'Bearer test' };
    const pairing = await app.inject({
      method: 'POST',
      url: '/whatsapp/connect',
      headers,
      payload: {},
    });
    expect(pairing.statusCode).toBe(202);
    expect(pairing.json().data.status).toBe('qr');

    const original = await db('whatsapp_accounts').where({ company_id: companyId }).first();
    expect(original).toMatchObject({
      status: 'qr',
      gateway_device_id: `moonwitness-company-${companyId}`,
    });
    providerConnected = true;
    providerLoggedIn = true;
    const connected = await app.inject({ method: 'GET', url: '/whatsapp/account', headers });
    expect(connected.json().data).toMatchObject({
      status: 'connected',
      phone_number: '6281234567890',
    });

    providerConnected = false;
    const reconnecting = await app.inject({ method: 'GET', url: '/whatsapp/account', headers });
    expect(reconnecting.json().data).toMatchObject({
      status: 'reconnecting',
      phone_number: '6281234567890',
      qr_code: null,
    });

    providerStatusUnavailable = true;
    const gatewayDown = await app.inject({ method: 'GET', url: '/whatsapp/account', headers });
    expect(gatewayDown.json().data).toMatchObject({
      status: 'error',
      last_error: expect.stringContaining('tahap: device_status, HTTP 503'),
    });

    providerStatusUnavailable = false;
    providerConnected = true;
    const recovered = await app.inject({ method: 'GET', url: '/whatsapp/account', headers });
    expect(recovered.json().data).toMatchObject({
      id: original.id,
      status: 'connected',
      phone_number: '6281234567890',
      qr_code: null,
    });
    await expect(
      db('whatsapp_accounts').where({ company_id: companyId }).first()
    ).resolves.toMatchObject({
      id: original.id,
      status: 'connected',
      gateway_device_id: `moonwitness-company-${companyId}`,
    });
    expect(
      await db('whatsapp_accounts').where({ company_id: companyId }).count({ count: '*' }).first()
    ).toMatchObject({
      count: 1,
    });
    expect(deviceCreateCount).toBe(1);
  });

  it('loads the linked phone from device-scoped app status when device status omits its JID', async () => {
    const headers = { authorization: 'Bearer test' };
    deviceExists = true;
    providerConnected = true;
    providerLoggedIn = true;
    providerDeviceStatusJidMissing = true;

    const connected = await app.inject({
      method: 'POST',
      url: '/whatsapp/connect',
      headers,
      payload: {},
    });

    expect(connected.statusCode).toBe(200);
    expect(connected.json().data).toMatchObject({
      status: 'connected',
      phone_number: '6281234567890',
    });
    expect(providerAppStatusDeviceIds).toEqual([`moonwitness-company-${companyId}`]);
    await expect(
      db('whatsapp_accounts').where({ company_id: companyId }).first()
    ).resolves.toMatchObject({
      status: 'connected',
      phone_number: '6281234567890',
    });

    const refreshed = await app.inject({ method: 'GET', url: '/whatsapp/account', headers });
    expect(refreshed.json().data).toMatchObject({
      status: 'connected',
      phone_number: '6281234567890',
    });
    expect(providerAppStatusDeviceIds).toEqual([`moonwitness-company-${companyId}`]);

    providerAppStatusUnavailable = true;
    const optionalLookupFailed = await app.inject({
      method: 'GET',
      url: '/whatsapp/account',
      headers,
    });
    expect(optionalLookupFailed.json().data).toMatchObject({
      status: 'connected',
      phone_number: '6281234567890',
      last_error: null,
    });
    expect(providerAppStatusDeviceIds).toEqual([`moonwitness-company-${companyId}`]);

    await db('whatsapp_accounts').where({ company_id: companyId }).update({ phone_number: null });
    const missingPhoneLookupFailed = await app.inject({
      method: 'GET',
      url: '/whatsapp/account',
      headers,
    });
    expect(missingPhoneLookupFailed.json().data).toMatchObject({
      status: 'connected',
      phone_number: null,
      last_error: null,
    });
    expect(providerAppStatusDeviceIds).toEqual([
      `moonwitness-company-${companyId}`,
      `moonwitness-company-${companyId}`,
    ]);

    const retrySuppressed = await app.inject({ method: 'GET', url: '/whatsapp/account', headers });
    expect(retrySuppressed.json().data.status).toBe('connected');
    expect(providerAppStatusDeviceIds).toHaveLength(2);
  });

  it('reports an expired QR when status is unavailable and its image has expired', async () => {
    const connected = await app.inject({
      method: 'POST',
      url: '/whatsapp/connect',
      headers: { authorization: 'Bearer test' },
      payload: {},
    });
    expect(connected.statusCode).toBe(202);
    providerStatusUnavailable = true;
    qrExpired = true;

    const account = await app.inject({
      method: 'GET',
      url: '/whatsapp/account',
      headers: { authorization: 'Bearer test' },
    });
    expect(account.json().data).toMatchObject({
      status: 'qr_expired',
      qr_code: null,
      last_error: 'QR code expired. Request a new code to continue pairing.',
    });
    await expect(
      db('whatsapp_accounts').where({ company_id: companyId }).first()
    ).resolves.toMatchObject({
      status: 'qr_expired',
      qr_code: null,
    });

    const refreshed = await app.inject({
      method: 'GET',
      url: '/whatsapp/account',
      headers: { authorization: 'Bearer test' },
    });
    expect(refreshed.json().data).toMatchObject({
      status: 'qr_expired',
      qr_code: null,
      last_error: 'QR code expired. Request a new code to continue pairing.',
    });
    await expect(
      db('whatsapp_accounts').where({ company_id: companyId }).first()
    ).resolves.toMatchObject({
      status: 'qr_expired',
      qr_code: null,
      last_error: 'QR code expired. Request a new code to continue pairing.',
    });

    providerStatusUnavailable = false;
    providerStatusMissing = true;
    const missingDeviceStatus = await app.inject({
      method: 'GET',
      url: '/whatsapp/account',
      headers: { authorization: 'Bearer test' },
    });
    expect(missingDeviceStatus.json().data).toMatchObject({
      status: 'qr_expired',
      qr_code: null,
      last_error: 'QR code expired. Request a new code to continue pairing.',
    });
  });

  it.skipIf(!postgres)(
    'upgrades the persisted account status check to allow an expired QR',
    async () => {
      await db.raw(
        'ALTER TABLE "whatsapp_accounts" DROP CONSTRAINT IF EXISTS "whatsapp_accounts_status_check"'
      );
      await db.raw(
        `ALTER TABLE "whatsapp_accounts"
       ADD CONSTRAINT "whatsapp_accounts_status_check"
       CHECK ("status" IN ('disconnected', 'connecting', 'qr', 'connected', 'reconnecting', 'error'))`
      );
      await db('_orm_addons').where({ name: 'orm-whatsapp' }).update({ version: '1.13.0' });

      await installAddons(db, [
        baseManifest,
        jobsManifest,
        notificationManifest,
        organizationManifest,
        whatsappManifest,
      ]);

      await expect(
        db('whatsapp_accounts').insert({ company_id: companyId, status: 'qr_expired' })
      ).resolves.toBeDefined();
      await expect(
        db('_orm_addons').where({ name: 'orm-whatsapp' }).first('version')
      ).resolves.toEqual(expect.objectContaining({ version: '1.14.0' }));
    },
    30_000
  );

  it('does not let a slow account poll overwrite a newer pairing QR', async () => {
    await db('whatsapp_accounts').insert({
      company_id: companyId,
      status: 'disconnected',
      gateway_device_id: `moonwitness-company-${companyId}`,
    });
    let signalStatusRequest!: () => void;
    const statusRequested = new Promise<void>((resolve) => {
      signalStatusRequest = resolve;
    });
    let releaseStatusRequest!: () => void;
    deviceStatusGate = new Promise<void>((resolve) => {
      releaseStatusRequest = resolve;
    });
    onDeviceStatusRequest = signalStatusRequest;

    const poll = app.inject({
      method: 'GET',
      url: '/whatsapp/account',
      headers: { authorization: 'Bearer test' },
    });
    await statusRequested;
    await db('whatsapp_accounts')
      .where({ company_id: companyId })
      .update({
        status: 'qr',
        qr_code: '/statics/images/qrcode/live.png',
        write_date: new Date(Date.now() + 1000).toISOString(),
      });
    releaseStatusRequest();
    await poll;

    await expect(
      db('whatsapp_accounts').where({ company_id: companyId }).first()
    ).resolves.toMatchObject({
      status: 'qr',
      qr_code: '/statics/images/qrcode/live.png',
    });
  });

  it('reports webhook availability without exposing the configured secret', async () => {
    delete process.env.WHATSAPP_WEBHOOK_URL;
    delete process.env.WHATSAPP_WEBHOOK_SECRET;
    const disabled = await app.inject({
      method: 'GET',
      url: '/whatsapp/account',
      headers: { authorization: 'Bearer test' },
    });
    expect(disabled.json().data.webhook_configured).toBe(false);

    try {
      process.env.WHATSAPP_WEBHOOK_URL = 'https://api.example.test';
      process.env.WHATSAPP_WEBHOOK_SECRET = 'test-webhook-secret-value-not-returned';
      const enabled = await app.inject({
        method: 'GET',
        url: '/whatsapp/account',
        headers: { authorization: 'Bearer test' },
      });
      expect(enabled.json().data.webhook_configured).toBe(true);
      expect(enabled.json().data).not.toHaveProperty('webhook_secret');
    } finally {
      delete process.env.WHATSAPP_WEBHOOK_URL;
      delete process.env.WHATSAPP_WEBHOOK_SECRET;
    }
  });

  it('creates a missing GoWA device when its detail endpoint returns 500 but the device list is empty', async () => {
    deviceLookupReturnsInternalError = true;
    const response = await app.inject({
      method: 'POST',
      url: '/whatsapp/connect',
      headers: { authorization: 'Bearer test' },
      payload: {},
    });

    expect(response.statusCode).toBe(202);
    expect(response.json().data.status).toBe('qr');
    expect(deviceListCount).toBe(1);
    expect(deviceCreateCount).toBe(1);
    expect(qrLoginCount).toBe(1);
  });

  it('returns safe, actionable pairing diagnostics for GoWA authentication and timeout failures', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ message: 'secret upstream detail' }), { status: 401 })
      )
    );
    const unauthorized = await app.inject({
      method: 'POST',
      url: '/whatsapp/connect',
      headers: { authorization: 'Bearer test' },
    });
    expect(unauthorized.statusCode).toBe(502);
    expect(unauthorized.json().error).toContain('GoWA menolak autentikasi');
    expect(unauthorized.json().error).toContain('tahap: device_lookup, HTTP 401');
    expect(unauthorized.json().error).not.toContain('secret upstream detail');
    await expect(
      db('whatsapp_accounts').where({ company_id: companyId }).first()
    ).resolves.toMatchObject({
      status: 'error',
      last_error: unauthorized.json().error,
    });

    await db('whatsapp_accounts').where({ company_id: companyId }).del();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const error = new Error('network timeout');
        error.name = 'TimeoutError';
        throw error;
      })
    );
    const timeout = await app.inject({
      method: 'POST',
      url: '/whatsapp/connect',
      headers: { authorization: 'Bearer test' },
    });
    expect(timeout.statusCode).toBe(502);
    expect(timeout.json().error).toContain('GoWA tidak merespons sebelum batas waktu');
    expect(timeout.json().error).toContain('tahap: device_lookup');
    expect(timeout.json().error).not.toContain('network timeout');
  });

  it('recognizes an existing device from the GoWA v9.6 device list response', async () => {
    deviceExists = true;
    deviceLookupReturnsInternalError = true;
    deviceListUsesV96Shape = true;

    const response = await app.inject({
      method: 'POST',
      url: '/whatsapp/connect',
      headers: { authorization: 'Bearer test' },
      payload: {},
    });

    expect(response.statusCode).toBe(202);
    expect(response.json().data.status).toBe('qr');
    expect(deviceListCount).toBe(1);
    expect(deviceCreateCount).toBe(0);
    expect(qrLoginCount).toBe(1);
  });

  it('repairs a connected account with a missing GoWA device mapping and allows pairing again', async () => {
    const [account] = await db('whatsapp_accounts')
      .insert({
        company_id: companyId,
        status: 'connected',
        phone_number: '6281234567890',
        gateway_device_id: null,
      })
      .returning(['id']);
    const headers = { authorization: 'Bearer test' };
    const stale = await app.inject({ method: 'GET', url: '/whatsapp/account', headers });
    expect(stale.statusCode).toBe(200);
    expect(stale.json().data).toMatchObject({
      id: account.id,
      status: 'disconnected',
      phone_number: null,
      qr_code: null,
      last_error: 'WhatsApp device mapping is missing. Connect again.',
    });
    await expect(db('whatsapp_accounts').where({ id: account.id }).first()).resolves.toMatchObject({
      status: 'disconnected',
      phone_number: null,
      gateway_device_id: null,
    });

    const reconnect = await app.inject({
      method: 'POST',
      url: '/whatsapp/connect',
      headers,
      payload: {},
    });
    expect(reconnect.statusCode).toBe(202);
    expect(reconnect.json().data.status).toBe('qr');
    expect(deviceCreateCount).toBe(1);
    await expect(db('whatsapp_accounts').where({ id: account.id }).first()).resolves.toMatchObject({
      status: 'qr',
      gateway_device_id: `moonwitness-company-${companyId}`,
    });
  });

  it('distinguishes a logged-out WhatsApp account from an unreachable GoWA gateway', async () => {
    const headers = { authorization: 'Bearer test' };
    const connect = await app.inject({ method: 'POST', url: '/whatsapp/connect', headers });
    expect(connect.statusCode).toBe(202);
    await app.inject({ method: 'POST', url: '/whatsapp/disconnect', headers });
    const accountAudits = await db('audit_logs').where({ model: 'whatsapp.account' }).orderBy('id');
    expect(accountAudits.map((entry) => entry.operation)).toEqual(['connect', 'disconnect']);
    expect(accountAudits.map((entry) => JSON.parse(entry.changes))).toEqual([
      { area: 'whatsapp', company_id: companyId },
      { area: 'whatsapp', company_id: companyId },
    ]);

    const loggedOut = await app.inject({ method: 'GET', url: '/whatsapp/account', headers });
    expect(loggedOut.json().data.status).toBe('disconnected');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('gateway offline');
      })
    );
    const gatewayDown = await app.inject({ method: 'GET', url: '/whatsapp/account', headers });
    expect(gatewayDown.json().data).toMatchObject({
      status: 'error',
      last_error: expect.stringContaining('GoWA tidak dapat dijangkau'),
    });
    expect(gatewayDown.json().data.last_error).toContain('tahap: device_status');
  });

  it('keeps account polling diagnostics actionable without exposing GoWA response details', async () => {
    await db('whatsapp_accounts').insert({
      company_id: companyId,
      status: 'connected',
      gateway_device_id: `moonwitness-company-${companyId}`,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ message: 'internal provider detail' }), { status: 401 })
      )
    );

    const response = await app.inject({
      method: 'GET',
      url: '/whatsapp/account',
      headers: { authorization: 'Bearer test' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().data).toMatchObject({
      status: 'error',
      last_error: expect.stringContaining('GoWA menolak autentikasi'),
    });
    expect(response.json().data.last_error).toContain('tahap: device_status, HTTP 401');
    expect(response.json().data.last_error).not.toContain('internal provider detail');
  });

  it('keeps ordinary company members read-only unless the WhatsApp action grants are present', async () => {
    const [account] = await db('whatsapp_accounts')
      .insert({
        company_id: companyId,
        status: 'connected',
        gateway_device_id: `moonwitness-company-${companyId}`,
      })
      .returning(['id']);
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: account.id,
        jid: '628111111111@s.whatsapp.net',
        name: 'Read only',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const headers = { authorization: 'Bearer test', 'x-test-role': 'user' };
    const status = await app.inject({ method: 'GET', url: '/whatsapp/account', headers });
    expect(status.statusCode).toBe(200);
    expect(status.json().data.permissions).toEqual({
      manage: false,
      manageConversations: false,
      createConversation: false,
      send: false,
      manageMessages: false,
    });
    expect(
      (await app.inject({ method: 'POST', url: '/whatsapp/connect', headers })).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/whatsapp/disconnect',
          headers,
          payload: {},
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/whatsapp/conversations',
          headers,
          payload: { phone: '6281234567890' },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/whatsapp/conversations/${conversation.id}/archive`,
          headers,
          payload: { archived: true },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/whatsapp/conversations/${conversation.id}/pin`,
          headers,
          payload: { pinned: true },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/whatsapp/conversations/${conversation.id}/messages`,
          headers,
          payload: { content: 'not allowed' },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/whatsapp/messages/999/retry',
          headers,
        })
      ).statusCode
    ).toBe(403);
  });

  it('stores private conversation notes with company scope and write authorization', async () => {
    const accountId = await connectAndMarkReady();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111111111@s.whatsapp.net',
        name: 'Notes conversation',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const url = `/whatsapp/conversations/${conversation.id}/notes`;
    const created = await app.inject({
      method: 'POST',
      url,
      headers: { authorization: 'Bearer test' },
      payload: { content: '  Internal follow-up\nDo not send to WhatsApp.  ' },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().data).toMatchObject({
      conversation_id: conversation.id,
      user_id: 1,
      body: 'Internal follow-up\nDo not send to WhatsApp.',
    });
    const listed = await app.inject({
      method: 'GET',
      url,
      headers: { authorization: 'Bearer test', 'x-test-role': 'user' },
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().data).toHaveLength(1);
    expect(listed.json().data[0].body).toBe('Internal follow-up\nDo not send to WhatsApp.');
    expect(await db('whatsapp_messages').where({ conversation_id: conversation.id })).toHaveLength(
      0
    );
    expect(
      await db('audit_logs').where({
        model: 'whatsapp.internal_note',
        record_id: created.json().data.id,
      })
    ).toHaveLength(1);

    const forbidden = await app.inject({
      method: 'POST',
      url,
      headers: { authorization: 'Bearer test', 'x-test-role': 'user' },
      payload: { content: 'Should be denied' },
    });
    expect(forbidden.statusCode).toBe(403);

    const foreign = await app.inject({
      method: 'GET',
      url,
      headers: { authorization: 'Bearer test', 'x-test-company': 'foreign' },
    });
    expect(foreign.statusCode).toBe(404);
  });

  it('manages company-scoped conversation labels and filters the inbox by label', async () => {
    const accountId = await connectAndMarkReady();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628222222222@s.whatsapp.net',
        name: 'Label conversation',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const [otherConversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628333333333@s.whatsapp.net',
        name: 'Other conversation',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const [created, duplicate] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/whatsapp/labels',
        headers: { authorization: 'Bearer test' },
        payload: { name: '  Priority  ', color: '#11AAFF' },
      }),
      app.inject({
        method: 'POST',
        url: '/whatsapp/labels',
        headers: { authorization: 'Bearer test' },
        payload: { name: 'priority' },
      }),
    ]);
    expect([created.statusCode, duplicate.statusCode].sort()).toEqual([201, 409]);
    const successfulCreate = created.statusCode === 201 ? created : duplicate;
    const label = successfulCreate.json().data as { id: number; name: string; color: string };
    expect(label.name.toLocaleLowerCase()).toBe('priority');
    expect(label.color).toMatch(/^#[0-9a-f]{6}$/u);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/whatsapp/labels',
          headers: { authorization: 'Bearer test' },
          payload: { name: 'Bad color', color: 'red' },
        })
      ).statusCode
    ).toBe(400);

    const update = await app.inject({
      method: 'PUT',
      url: `/whatsapp/conversations/${conversation.id}/labels`,
      headers: { authorization: 'Bearer test' },
      payload: { label_ids: [label.id] },
    });
    expect(update.statusCode).toBe(200);
    expect(update.json().data).toEqual([label]);
    const page = await app.inject({
      method: 'GET',
      url: `/whatsapp/conversations?label_id=${label.id}`,
      headers: { authorization: 'Bearer test' },
    });
    expect(page.statusCode).toBe(200);
    expect(page.json().data.map((item: { id: number }) => item.id)).toEqual([conversation.id]);
    expect(page.json().data[0].labels).toEqual([label]);

    const foreignLabel = await db('whatsapp_labels')
      .insert({
        company_id: foreignCompanyId,
        name: 'Foreign',
        normalized_name: 'foreign',
        color: '#000000',
      })
      .returning(['id']);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/whatsapp/conversations/${conversation.id}/labels`,
          headers: { authorization: 'Bearer test' },
          payload: { label_ids: [foreignLabel[0].id] },
        })
      ).statusCode
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/whatsapp/labels',
          headers: { authorization: 'Bearer test', 'x-test-company': 'foreign' },
        })
      )
        .json()
        .data.map((item: { id: number }) => item.id)
    ).toEqual([foreignLabel[0].id]);
    const readOnlyUpdate = await app.inject({
      method: 'PUT',
      url: `/whatsapp/conversations/${otherConversation.id}/labels`,
      headers: { authorization: 'Bearer test', 'x-test-role': 'user' },
      payload: { label_ids: [label.id] },
    });
    expect(readOnlyUpdate.statusCode, JSON.stringify(readOnlyUpdate.json())).toBe(403);

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/whatsapp/labels/${label.id}`,
      headers: { authorization: 'Bearer test' },
    });
    expect(deleted.statusCode).toBe(200);
    expect(
      await db('whatsapp_conversation_labels').where({ company_id: companyId, label_id: label.id })
    ).toHaveLength(0);
    expect(
      await db('audit_logs').where({ model: 'whatsapp.label', record_id: label.id })
    ).toHaveLength(2);
  });

  it('assigns chats to company agents and teams and filters open, closed, and queue views', async () => {
    const accountId = await connectAndMarkReady();
    const superadmin = await db('users').where({ login: 'superadmin' }).first('id', 'login');
    const team = await db('organization_teams')
      .where({ company_id: companyId, code: 'api' })
      .first();
    expect(superadmin).toBeDefined();
    expect(team).toBeDefined();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628444444444@s.whatsapp.net',
        name: 'Assignment conversation',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const auth = {
      authorization: 'Bearer test',
      'x-test-user-id': String(superadmin.id),
    };

    const agents = await app.inject({ method: 'GET', url: '/whatsapp/agents', headers: auth });
    expect(agents.statusCode).toBe(200);
    expect(agents.json().data.members).toContainEqual(
      expect.objectContaining({
        id: Number(superadmin.id),
        login: 'superadmin',
        team_id: Number(team.id),
        team_name: 'API',
      })
    );
    expect(agents.json().data.teams).toContainEqual({ id: Number(team.id), name: 'API' });

    const assigned = await app.inject({
      method: 'PUT',
      url: `/whatsapp/conversations/${conversation.id}/assignment`,
      headers: auth,
      payload: { assigned_user_id: Number(superadmin.id), assigned_team_id: Number(team.id) },
    });
    expect(assigned.statusCode).toBe(200);
    const mine = await app.inject({
      method: 'GET',
      url: `/whatsapp/conversations?queue=mine&team_id=${team.id}&work_state=open`,
      headers: auth,
    });
    expect(mine.statusCode).toBe(200);
    expect(mine.json().data).toEqual([
      expect.objectContaining({
        id: conversation.id,
        assigned_user_name: 'superadmin',
        assigned_team_name: 'API',
        work_state: 'open',
      }),
    ]);

    const readOnlyState = await app.inject({
      method: 'PUT',
      url: `/whatsapp/conversations/${conversation.id}/state`,
      headers: { ...auth, 'x-test-role': 'user' },
      payload: { work_state: 'closed' },
    });
    expect(readOnlyState.statusCode).toBe(403);
    const closed = await app.inject({
      method: 'PUT',
      url: `/whatsapp/conversations/${conversation.id}/state`,
      headers: auth,
      payload: { work_state: 'closed' },
    });
    expect(closed.statusCode).toBe(200);
    expect(closed.json().data.work_state).toBe('closed');
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/whatsapp/conversations?work_state=open',
          headers: auth,
        })
      ).json().data
    ).toHaveLength(0);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/whatsapp/conversations?work_state=closed',
          headers: auth,
        })
      )
        .json()
        .data.map((item: { id: number }) => item.id)
    ).toEqual([conversation.id]);

    const teamQueueAssignment = await app.inject({
      method: 'PUT',
      url: `/whatsapp/conversations/${conversation.id}/assignment`,
      headers: auth,
      payload: { assigned_user_id: null, assigned_team_id: Number(team.id) },
    });
    expect(teamQueueAssignment.statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/whatsapp/conversations?team_id=${team.id}&work_state=closed`,
          headers: auth,
        })
      ).json().data
    ).toHaveLength(1);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/whatsapp/conversations?queue=unassigned',
          headers: auth,
        })
      ).json().data
    ).toHaveLength(0);

    const cleared = await app.inject({
      method: 'PUT',
      url: `/whatsapp/conversations/${conversation.id}/assignment`,
      headers: auth,
      payload: { assigned_user_id: null, assigned_team_id: null },
    });
    expect(cleared.statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/whatsapp/conversations?queue=unassigned',
          headers: auth,
        })
      )
        .json()
        .data.map((item: { id: number }) => item.id)
    ).toEqual([conversation.id]);
    expect(
      await db('audit_logs').where({ model: 'whatsapp.conversation', record_id: conversation.id })
    ).toHaveLength(4);
  });

  it('reuses an active pairing QR and reports an expired QR so it can be refreshed', async () => {
    const auth = { authorization: 'Bearer test' };
    const first = await app.inject({ method: 'POST', url: '/whatsapp/connect', headers: auth });
    expect(first.statusCode).toBe(202);
    expect(qrLoginCount).toBe(1);
    const repeated = await app.inject({ method: 'POST', url: '/whatsapp/connect', headers: auth });
    expect(repeated.statusCode).toBe(202);
    expect(repeated.json().data).toMatchObject({ id: first.json().data.id, status: 'qr' });
    expect(qrLoginCount).toBe(1);
    expect(deviceCreateCount).toBe(1);

    qrExpired = true;
    const expired = await app.inject({ method: 'GET', url: '/whatsapp/account', headers: auth });
    expect(expired.json().data).toMatchObject({
      status: 'qr_expired',
      qr_code: null,
      last_error: expect.stringContaining('expired'),
    });

    qrExpired = false;
    const refreshed = await app.inject({ method: 'POST', url: '/whatsapp/connect', headers: auth });
    expect(refreshed.statusCode).toBe(202);
    expect(refreshed.json().data.status).toBe('qr');
    expect(qrLoginCount).toBe(2);
    expect(deviceCreateCount).toBe(1);
  });

  it('serializes simultaneous connect requests for one company', async () => {
    const headers = { authorization: 'Bearer test' };
    const responses = await Promise.all([
      app.inject({ method: 'POST', url: '/whatsapp/connect', headers }),
      app.inject({ method: 'POST', url: '/whatsapp/connect', headers }),
    ]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([202, 202]);
    expect(deviceCreateCount).toBe(1);
    expect(qrLoginCount).toBe(1);
    expect(await db('whatsapp_accounts').where({ company_id: companyId })).toHaveLength(1);
  });

  it('limits outbound message bursts per company and user', async () => {
    const accountId = await connectAndMarkReady();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111111111@s.whatsapp.net',
        name: 'Rate limit test',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const responses = [];
    for (let attempt = 0; attempt < 21; attempt++) {
      responses.push(
        await app.inject({
          method: 'POST',
          url: `/whatsapp/conversations/${conversation.id}/messages`,
          headers: { authorization: 'Bearer test', 'idempotency-key': randomUUID() },
          payload: { content: `Burst ${attempt}` },
        })
      );
    }
    expect(responses.slice(0, 20).every((response) => response.statusCode === 202)).toBe(true);
    expect(responses[20]?.statusCode).toBe(429);
  });

  it('ignores or rejects client supplied company, device, and JID routing fields', async () => {
    const accountId = await connectAndMarkReady();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111111111@s.whatsapp.net',
        name: 'Scoped conversation',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const rejected = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversation.id}/messages`,
      headers: { authorization: 'Bearer test', 'idempotency-key': randomUUID() },
      payload: {
        content: 'must use the server scoped JID',
        company_id: companyId + 1000,
        device_id: 'untrusted-device',
        phone: '6289999999999@s.whatsapp.net',
      },
    });
    expect(rejected.statusCode).toBe(400);
  });

  it('keeps account, conversations, messages, media, and disconnect scoped to the active company', async () => {
    const accountId = await connectAndMarkReady();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111111111@s.whatsapp.net',
        name: 'Tenant private chat',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const [message] = await db('whatsapp_messages')
      .insert({
        company_id: companyId,
        account_id: accountId,
        conversation_id: conversation.id,
        external_id: 'tenant-private-media',
        direction: 'inbound',
        message_type: 'image',
        status: 'received',
        media_key: 'tenant-private-object',
        media_mime_type: 'image/png',
      })
      .returning(['id']);
    const headers = { authorization: 'Bearer test', 'x-test-company': 'foreign' };
    expect(
      (await app.inject({ method: 'GET', url: '/whatsapp/account', headers })).json().data
    ).toMatchObject({
      status: 'disconnected',
      phone_number: null,
    });
    expect(
      (await app.inject({ method: 'GET', url: '/whatsapp/conversations', headers })).json().data
    ).toEqual([]);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/whatsapp/conversations/${conversation.id}/messages`,
          headers,
        })
      ).statusCode
    ).toBe(404);
    const foreignConnect = await app.inject({ method: 'POST', url: '/whatsapp/connect', headers });
    expect(foreignConnect.statusCode).toBeGreaterThanOrEqual(200);
    expect(foreignConnect.statusCode).toBeLessThan(300);
    expect((await db('whatsapp_accounts').where({ company_id: companyId }).first()).status).toBe(
      'connected'
    );
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/whatsapp/conversations/${conversation.id}/messages`,
          headers: { ...headers, 'idempotency-key': randomUUID() },
          payload: { content: 'must stay private' },
        })
      ).statusCode
    ).toBe(404);
    expect(
      (await app.inject({ method: 'GET', url: `/whatsapp/media/${message.id}`, headers }))
        .statusCode
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/whatsapp/messages/${message.id}/retry`,
          headers,
        })
      ).statusCode
    ).toBe(404);
    const foreignAccount = await db('whatsapp_accounts')
      .where({ company_id: foreignCompanyId })
      .first();
    expect(foreignAccount).toBeTruthy();
    const [foreignConversation] = await db('whatsapp_conversations')
      .insert({
        company_id: foreignCompanyId,
        account_id: foreignAccount.id,
        jid: '628333333333@s.whatsapp.net',
        name: 'Foreign private chat',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const [foreignMessage] = await db('whatsapp_messages')
      .insert({
        company_id: foreignCompanyId,
        account_id: foreignAccount.id,
        conversation_id: foreignConversation.id,
        external_id: 'foreign-private-media',
        direction: 'inbound',
        message_type: 'image',
        status: 'received',
        media_key: 'foreign-private-object',
        media_mime_type: 'image/png',
      })
      .returning(['id']);
    stored.set('foreign-private-object', Buffer.from('foreign-image'));
    const mainHeaders = { authorization: 'Bearer test' };
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/whatsapp/conversations/${foreignConversation.id}/messages`,
          headers: mainHeaders,
        })
      ).statusCode
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/whatsapp/media/${foreignMessage.id}`,
          headers: mainHeaders,
        })
      ).statusCode
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/whatsapp/messages/${foreignMessage.id}/retry`,
          headers: mainHeaders,
        })
      ).statusCode
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/whatsapp/conversations/${foreignConversation.id}/messages`,
          headers: { ...mainHeaders, 'idempotency-key': randomUUID() },
          payload: { content: 'cross tenant attempt' },
        })
      ).statusCode
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/whatsapp/conversations',
          headers: { authorization: 'Bearer test', 'x-test-company': 'foreign' },
        })
      )
        .json()
        .data.map((chat: { id: number }) => chat.id)
    ).toContain(foreignConversation.id);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/whatsapp/media/${foreignMessage.id}`,
          headers: { authorization: 'Bearer test', 'x-test-company': 'foreign' },
        })
      ).body
    ).toBe('foreign-image');
    expect(
      (await app.inject({ method: 'POST', url: '/whatsapp/disconnect', headers, payload: {} }))
        .statusCode
    ).toBe(200);
    expect((await db('whatsapp_accounts').where({ company_id: companyId }).first()).status).toBe(
      'connected'
    );
    expect(
      (await db('whatsapp_accounts').where({ company_id: foreignCompanyId }).first()).status
    ).toBe('disconnected');
  });

  it('uses record IDs as stable tie-breakers for equal conversation and message timestamps', async () => {
    const accountId = await connectAndMarkReady();
    const sameTime = '2026-10-23T11:00:00.000Z';
    const firstConversation = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111111111@s.whatsapp.net',
        name: 'First',
        is_group: false,
        unread_count: 0,
        last_message_at: sameTime,
      })
      .returning(['id']);
    const secondConversation = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628222222222@s.whatsapp.net',
        name: 'Second',
        is_group: false,
        unread_count: 0,
        last_message_at: sameTime,
      })
      .returning(['id']);
    const inbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    expect(
      inbox
        .json()
        .data.slice(0, 2)
        .map((item: { id: number }) => item.id)
    ).toEqual([secondConversation[0].id, firstConversation[0].id]);

    const conversationId = Number(firstConversation[0].id);
    const firstMessage = await db('whatsapp_messages')
      .insert({
        company_id: companyId,
        account_id: accountId,
        conversation_id: conversationId,
        external_id: 'same-time-first',
        direction: 'inbound',
        message_type: 'text',
        content: 'First message',
        status: 'received',
        create_date: sameTime,
      })
      .returning(['id']);
    const secondMessage = await db('whatsapp_messages')
      .insert({
        company_id: companyId,
        account_id: accountId,
        conversation_id: conversationId,
        external_id: 'same-time-second',
        direction: 'inbound',
        message_type: 'text',
        content: 'Second message',
        status: 'received',
        create_date: sameTime,
      })
      .returning(['id']);
    const messages = await app.inject({
      method: 'GET',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: { authorization: 'Bearer test' },
    });
    expect(messages.json().data.map((item: { id: number }) => item.id)).toEqual([
      secondMessage[0].id,
      firstMessage[0].id,
    ]);
  });

  it('sends a GoWA read receipt for the newest cached inbound message', async () => {
    const accountId = await connectAndMarkReady();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111111111@s.whatsapp.net',
        name: 'Private',
        is_group: false,
        unread_count: 2,
      })
      .returning(['id']);
    const [inbound] = await db('whatsapp_messages')
      .insert({
        company_id: companyId,
        account_id: accountId,
        conversation_id: conversation.id,
        external_id: 'provider-inbound-read-id',
        direction: 'inbound',
        message_type: 'text',
        content: 'Read this',
        status: 'received',
        create_date: '2026-10-23T11:00:00.000Z',
      })
      .returning(['id']);

    const response = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversation.id}/read`,
      headers: { authorization: 'Bearer test' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toEqual({ marked: true, message_id: inbound.id });
    expect(providerReadRequests[0]?.pathname).toBe('/message/provider-inbound-read-id/read');
    expect(providerReadBodies[0]).toEqual({ phone: '628111111111@s.whatsapp.net' });
    expect(
      (await db('whatsapp_conversations').where({ id: conversation.id }).first()).unread_count
    ).toBe(2);
    expect(
      await db('audit_logs')
        .where({ model: 'whatsapp.message', record_id: inbound.id, operation: 'mark_read' })
        .first()
    ).toBeTruthy();

    await db('whatsapp_conversation_reads')
      .insert({
        company_id: companyId,
        conversation_id: conversation.id,
        user_id: 1,
        last_read_message_id: inbound.id + 100,
        last_read_at: '2026-10-23T12:00:00.000Z',
      })
      .onConflict(['company_id', 'conversation_id', 'user_id'])
      .merge();
    const repeatedRead = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversation.id}/read`,
      headers: { authorization: 'Bearer test' },
    });
    expect(repeatedRead.statusCode).toBe(200);
    expect(
      await db('whatsapp_conversation_reads')
        .where({ company_id: companyId, conversation_id: conversation.id, user_id: 1 })
        .first()
    ).toMatchObject({
      last_read_message_id: inbound.id + 100,
      last_read_at: '2026-10-23T12:00:00.000Z',
    });

    await db('whatsapp_conversations').where({ id: conversation.id }).update({ unread_count: 1 });
    failReadReceipt = true;
    const failed = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversation.id}/read`,
      headers: { authorization: 'Bearer test' },
    });
    expect(failed.statusCode).toBe(502);
    expect(
      (await db('whatsapp_conversations').where({ id: conversation.id }).first()).unread_count
    ).toBe(1);

    const foreign = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversation.id}/read`,
      headers: { authorization: 'Bearer test', 'x-test-company': 'foreign' },
    });
    expect(foreign.statusCode).toBe(404);
    expect(providerReadRequests).toHaveLength(3);
  });

  it('calculates unread counts and cursors per user, and filters unread conversations', async () => {
    const accountId = await connectAndMarkReady();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111111111@s.whatsapp.net',
        name: 'Unread private',
        is_group: false,
      })
      .returning(['id']);
    const [otherConversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628222222222@s.whatsapp.net',
        name: 'Other unread',
        is_group: false,
      })
      .returning(['id']);
    const inboundRows = await db('whatsapp_messages')
      .insert([
        {
          company_id: companyId,
          account_id: accountId,
          conversation_id: conversation.id,
          external_id: 'unread-first',
          direction: 'inbound',
          message_type: 'text',
          content: 'First',
          status: 'received',
          create_date: '2026-10-23T10:00:00.000Z',
        },
        {
          company_id: companyId,
          account_id: accountId,
          conversation_id: conversation.id,
          external_id: 'unread-latest',
          direction: 'inbound',
          message_type: 'text',
          content: 'Latest',
          status: 'received',
          create_date: '2026-10-23T11:00:00.000Z',
        },
        {
          company_id: companyId,
          account_id: accountId,
          conversation_id: otherConversation.id,
          external_id: 'other-unread',
          direction: 'inbound',
          message_type: 'text',
          content: 'Other',
          status: 'received',
          create_date: '2026-10-23T12:00:00.000Z',
        },
      ])
      .returning(['id']);

    const beforeRead = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    expect(beforeRead.statusCode).toBe(200);
    expect(
      beforeRead
        .json()
        .data.map((item: { id: number; unread_count: number }) => [item.id, item.unread_count])
    ).toEqual(
      expect.arrayContaining([
        [conversation.id, 2],
        [otherConversation.id, 1],
      ])
    );

    const markRead = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversation.id}/read`,
      headers: { authorization: 'Bearer test' },
    });
    expect(markRead.statusCode).toBe(200);
    expect(markRead.json().data.message_id).toBe(inboundRows[1].id);

    const unreadForCurrentUser = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations?unread=true',
      headers: { authorization: 'Bearer test' },
    });
    expect(unreadForCurrentUser.json().data).toHaveLength(1);
    expect(unreadForCurrentUser.json().data[0]).toMatchObject({
      id: otherConversation.id,
      unread_count: 1,
    });

    const unreadForAnotherUser = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations?unread=true',
      headers: { authorization: 'Bearer test', 'x-test-user-id': '2' },
    });
    expect(unreadForAnotherUser.json().data).toHaveLength(2);
    expect(
      unreadForAnotherUser.json().data.find((item: { id: number }) => item.id === conversation.id)
        .unread_count
    ).toBe(2);

    const invalidUnread = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations?unread=maybe',
      headers: { authorization: 'Bearer test' },
    });
    expect(invalidUnread.statusCode).toBe(400);
  });

  it('syncs recent inbound messages from updated chats before calculating unread counts', async () => {
    await connectAndMarkReady();
    const jid = '628333333333@s.whatsapp.net';
    providerChats = [
      {
        jid,
        name: 'New inbound chat',
        last_message_time: '2026-10-24T14:00:00.000Z',
      },
    ];
    providerMessages = [
      {
        id: 'provider-unread-message',
        is_from_me: false,
        media_type: 'text',
        content: 'New message from provider',
        timestamp: '2026-10-24T14:00:00.000Z',
      },
      {
        id: 'provider-unread-message',
        is_from_me: false,
        media_type: 'text',
        content: 'New message from provider',
        timestamp: '2026-10-24T14:00:00.000Z',
      },
    ];

    const inbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations?unread=true',
      headers: { authorization: 'Bearer test' },
    });

    expect(inbox.statusCode).toBe(200);
    expect(inbox.json().data).toHaveLength(1);
    expect(inbox.json().data[0]).toMatchObject({ name: 'New inbound chat', unread_count: 1 });
    expect(providerMessageRequests[0]?.searchParams.get('limit')).toBe('100');
    await expect(
      db('whatsapp_messages')
        .where({ company_id: companyId, external_id: 'provider-unread-message' })
        .first()
    ).resolves.toMatchObject({ direction: 'inbound', content: 'New message from provider' });
  });

  it('retries unread synchronization after a provider preview failure', async () => {
    await connectAndMarkReady();
    const jid = '628444444444@s.whatsapp.net';
    const timestamp = '2026-10-24T15:00:00.000Z';
    providerChats = [{ jid, name: 'Retry preview', last_message_time: timestamp }];
    providerMessages = [
      {
        id: 'retry-preview-message',
        is_from_me: false,
        media_type: 'text',
        content: 'Retry should sync me',
        timestamp,
      },
    ];
    failPreviewFetch = true;

    const failed = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    expect(failed.statusCode).toBe(200);
    expect(providerMessageRequests).toHaveLength(1);
    const [failedConversation] = await db('whatsapp_conversations').where({
      company_id: companyId,
      jid,
    });
    expect(failedConversation.last_message_sync_at).toBeNull();

    failPreviewFetch = false;
    const retried = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    expect(retried.statusCode).toBe(200);
    expect(providerMessageRequests).toHaveLength(2);
    expect(retried.json().data[0]).toMatchObject({
      unread_count: 1,
      last_message: 'Retry should sync me',
    });
    expect(
      await db('whatsapp_conversations').where({ company_id: companyId, jid }).first()
    ).toMatchObject({ last_message_sync_at: timestamp });
  });

  it('recovers unread messages across provider pages after webhook delivery was interrupted', async () => {
    await connectAndMarkReady();
    const account = await db('whatsapp_accounts').where({ company_id: companyId }).first();
    const jid = '628444444445@s.whatsapp.net';
    const previousSync = '2026-10-24T15:00:00.000Z';
    const latestTime = new Date(Date.parse(previousSync) + 750_000).toISOString();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: account.id,
        jid,
        name: 'Interrupted webhook chat',
        is_group: false,
        unread_count: 0,
        last_message_sync_at: previousSync,
      })
      .returning(['id']);
    providerChats = [{ jid, name: 'Interrupted webhook chat', last_message_time: latestTime }];
    providerMessages = Array.from({ length: 750 }, (_, index) => {
      const sequence = 750 - index;
      return {
        id: `recovered-inbound-${sequence}`,
        is_from_me: false,
        media_type: 'text',
        content: `Recovered message ${sequence}`,
        timestamp: new Date(Date.parse(previousSync) + sequence * 1_000).toISOString(),
      };
    });

    const inbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations?unread=true',
      headers: { authorization: 'Bearer test' },
    });

    expect(inbox.statusCode).toBe(200);
    expect(inbox.json().data).toContainEqual(
      expect.objectContaining({ id: conversation.id, unread_count: 600 })
    );
    await expect(
      db('whatsapp_conversations').where({ id: conversation.id }).first()
    ).resolves.toMatchObject({
      history_sync_offset: 600,
      last_message_sync_at: previousSync,
    });

    const nextInbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations?unread=true',
      headers: { authorization: 'Bearer test' },
    });
    expect(nextInbox.statusCode).toBe(200);
    expect(nextInbox.json().data).toContainEqual(
      expect.objectContaining({ id: conversation.id, unread_count: 750 })
    );
    expect(providerMessageRequests.map((request) => request.searchParams.get('offset'))).toEqual([
      '0',
      '100',
      '200',
      '300',
      '400',
      '500',
      '0',
      '600',
      '700',
    ]);
    await expect(
      db('whatsapp_messages').where({ company_id: companyId, conversation_id: conversation.id })
    ).resolves.toHaveLength(750);
    await expect(
      db('whatsapp_conversations').where({ id: conversation.id }).first()
    ).resolves.toMatchObject({
      history_sync_offset: 0,
      last_message_sync_at: latestTime,
    });
  });

  it('retries a failed history page without advancing the unread synchronization cursor', async () => {
    await connectAndMarkReady();
    const account = await db('whatsapp_accounts').where({ company_id: companyId }).first();
    const jid = '628444444446@s.whatsapp.net';
    const previousSync = '2026-10-24T16:00:00.000Z';
    const latestTime = new Date(Date.parse(previousSync) + 250_000).toISOString();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: account.id,
        jid,
        name: 'History retry chat',
        is_group: false,
        unread_count: 0,
        last_message_sync_at: previousSync,
      })
      .returning(['id']);
    providerChats = [{ jid, name: 'History retry chat', last_message_time: latestTime }];
    providerMessages = Array.from({ length: 250 }, (_, index) => {
      const sequence = 250 - index;
      return {
        id: `retry-inbound-${sequence}`,
        is_from_me: false,
        media_type: 'text',
        content: `Retry message ${sequence}`,
        timestamp: new Date(Date.parse(previousSync) + sequence * 1_000).toISOString(),
      };
    });
    failPreviewOffset = 100;

    const failed = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations?unread=true',
      headers: { authorization: 'Bearer test' },
    });
    expect(failed.statusCode).toBe(200);
    expect(
      await db('whatsapp_messages').where({
        company_id: companyId,
        conversation_id: conversation.id,
      })
    ).toHaveLength(0);
    await expect(
      db('whatsapp_conversations').where({ id: conversation.id }).first()
    ).resolves.toMatchObject({ history_sync_offset: 0, last_message_sync_at: previousSync });

    failPreviewOffset = null;
    const retried = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations?unread=true',
      headers: { authorization: 'Bearer test' },
    });
    expect(retried.json().data).toContainEqual(
      expect.objectContaining({ id: conversation.id, unread_count: 250 })
    );
    expect(providerMessageRequests.map((request) => request.searchParams.get('offset'))).toEqual([
      '0',
      '100',
      '0',
      '100',
      '200',
    ]);
    await expect(
      db('whatsapp_messages').where({ company_id: companyId, conversation_id: conversation.id })
    ).resolves.toHaveLength(250);
  });

  it('archives and unarchives company-scoped conversations, and pins them in provider order', async () => {
    await connectAndMarkReady();
    const jid = '628111111111@s.whatsapp.net';
    providerChats = [
      { jid, name: 'Operations chat', last_message_time: '2026-10-24T10:00:00Z' },
      {
        jid: '628222222222@s.whatsapp.net',
        name: 'Other chat',
        last_message_time: '2026-10-24T10:00:00Z',
      },
    ];
    const activeInbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    const conversationId = activeInbox.json().data.find((chat: { jid: string }) => chat.jid === jid)
      .id as number;

    const foreignArchive = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversationId}/archive`,
      headers: { authorization: 'Bearer test', 'x-test-company': 'foreign' },
      payload: { archived: true },
    });
    expect(foreignArchive.statusCode).toBe(404);
    const invalidArchive = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversationId}/archive`,
      headers: { authorization: 'Bearer test' },
      payload: { archived: 'true' },
    });
    expect(invalidArchive.statusCode).toBe(400);

    const pinned = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversationId}/pin`,
      headers: { authorization: 'Bearer test' },
      payload: { pinned: true },
    });
    expect(pinned.statusCode).toBe(200);
    expect(pinned.json().data.is_pinned).toBe(true);
    expect(providerChatActions.at(-1)).toEqual({ path: 'pin', body: { pinned: true } });
    const afterPin = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations?archived=false',
      headers: { authorization: 'Bearer test' },
    });
    expect(afterPin.json().data[0].jid).toBe(jid);

    const archived = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversationId}/archive`,
      headers: { authorization: 'Bearer test' },
      payload: { archived: true },
    });
    expect(archived.statusCode).toBe(200);
    expect(archived.json().data.is_archived).toBe(true);
    expect(providerChatActions.at(-1)).toEqual({ path: 'archive', body: { archived: true } });
    const activeAfterArchive = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations?archived=false',
      headers: { authorization: 'Bearer test' },
    });
    expect(activeAfterArchive.json().data.map((chat: { jid: string }) => chat.jid)).toEqual([
      '628222222222@s.whatsapp.net',
    ]);
    const archivedInbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations?archived=true',
      headers: { authorization: 'Bearer test' },
    });
    expect(archivedInbox.json().data[0]).toMatchObject({ id: conversationId, is_archived: true });
    expect(providerChatRequests.at(-1)?.searchParams.get('archived')).toBe('true');

    const unarchived = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversationId}/archive`,
      headers: { authorization: 'Bearer test' },
      payload: { archived: false },
    });
    expect(unarchived.json().data).toMatchObject({ is_archived: false, is_pinned: true });
    const restoredActive = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations?archived=false',
      headers: { authorization: 'Bearer test' },
    });
    expect(restoredActive.json().data[0].jid).toBe(jid);
    const audits = await db('audit_logs')
      .where({ model: 'whatsapp.conversation', record_id: conversationId })
      .orderBy('id');
    expect(audits.map((entry) => entry.operation)).toEqual(['pin', 'archive', 'unarchive']);
  });

  it('syncs private and group inboxes and maps GoWA messages without exposing provider session data', async () => {
    await connectAndMarkReady();
    providerChats = [
      {
        jid: '628111111111@s.whatsapp.net',
        name: 'Private',
        last_message_time: '2026-10-23T10:00:00Z',
      },
      { jid: '123456@g.us', name: 'Team', last_message_time: '2026-10-23T11:00:00Z' },
    ];
    const inbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    expect(inbox.statusCode).toBe(200);
    expect(
      inbox.json().data.map((chat: { jid: string; is_group: boolean }) => [chat.jid, chat.is_group])
    ).toEqual([
      ['123456@g.us', true],
      ['628111111111@s.whatsapp.net', false],
    ]);
    const chatPageOne = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations?limit=1&offset=0',
      headers: { authorization: 'Bearer test' },
    });
    const chatPageTwo = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations?limit=1&offset=1',
      headers: { authorization: 'Bearer test' },
    });
    expect(chatPageOne.json().data.map((chat: { jid: string }) => chat.jid)).toEqual([
      '123456@g.us',
    ]);
    expect(chatPageTwo.json().data.map((chat: { jid: string }) => chat.jid)).toEqual([
      '628111111111@s.whatsapp.net',
    ]);
    expect(providerChatRequests[1]?.searchParams.get('limit')).toBe('100');
    expect(providerChatRequests[2]?.searchParams.get('limit')).toBe('1');
    expect(providerChatRequests[2]?.searchParams.get('offset')).toBe('1');

    providerMessages = [
      {
        id: 'incoming-image',
        chat_jid: '123456@g.us',
        sender: '628222222222@s.whatsapp.net',
        content: 'See this',
        timestamp: '2026-10-23T11:05:00Z',
        is_from_me: false,
        media_type: 'image',
        filename: 'incoming.png',
      },
      {
        id: 'outgoing-text',
        chat_jid: '123456@g.us',
        sender: '6281234567890@s.whatsapp.net',
        content: 'Noted',
        timestamp: '2026-10-23T11:06:00Z',
        is_from_me: true,
        media_type: 'text',
      },
    ];
    const conversationId = inbox
      .json()
      .data.find((chat: { is_group: boolean }) => chat.is_group).id;
    const messages = await app.inject({
      method: 'GET',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: { authorization: 'Bearer test' },
    });
    expect(messages.json().data.map((item: { content: string }) => item.content)).toEqual([
      'Noted',
      'See this',
    ]);
    const incomingImage = messages
      .json()
      .data.find((item: { content: string }) => item.content === 'See this');
    expect(incomingImage).toMatchObject({ is_unread: true, is_last_read: false });
    await db('whatsapp_conversation_reads').insert({
      company_id: companyId,
      conversation_id: conversationId,
      user_id: 1,
      last_read_message_id: incomingImage.id,
      last_read_at: incomingImage.create_date,
    });
    const messagesWithReadCursor = await app.inject({
      method: 'GET',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: { authorization: 'Bearer test' },
    });
    expect(
      messagesWithReadCursor
        .json()
        .data.find((item: { id: number }) => item.id === incomingImage.id)
    ).toMatchObject({ is_unread: false, is_last_read: true });
    expect(
      messagesWithReadCursor
        .json()
        .data.find((item: { content: string }) => item.content === 'Noted')
    ).toMatchObject({ is_unread: false, is_last_read: false });
    providerMessages.push(
      {
        id: 'late-arriving-old-message',
        chat_jid: '123456@g.us',
        content: 'Old message',
        timestamp: '2020-01-01T00:00:00Z',
        is_from_me: false,
      },
      {
        id: 'invalid-timestamp-message',
        chat_jid: '123456@g.us',
        content: 'Bad timestamp',
        timestamp: 'not-a-date',
        is_from_me: false,
      }
    );
    const refreshedMessages = await app.inject({
      method: 'GET',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: { authorization: 'Bearer test' },
    });
    expect(
      refreshedMessages.json().data.map((item: { content: string }) => item.content)
    ).toContain('Old message');
    expect(
      refreshedMessages.json().data.map((item: { content: string }) => item.content)
    ).not.toContain('Bad timestamp');
    const refreshedConversation = await db('whatsapp_conversations')
      .where({ id: conversationId, company_id: companyId })
      .first();
    expect(refreshedConversation.last_message).toBe('Noted');
    expect(refreshedConversation.last_message_at).toBe('2026-10-23T11:06:00.000Z');
    const contentSearch = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations?search=noted&limit=50&offset=0',
      headers: { authorization: 'Bearer test' },
    });
    expect(contentSearch.statusCode).toBe(200);
    expect(contentSearch.json().data.map((chat: { jid: string }) => chat.jid)).toEqual([
      '123456@g.us',
    ]);
    expect(providerChatRequests[4]?.searchParams.get('search')).toBe('noted');
    const phoneSearch = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations?search=628111111111&limit=50&offset=0',
      headers: { authorization: 'Bearer test' },
    });
    expect(phoneSearch.json().data.map((chat: { jid: string }) => chat.jid)).toEqual([
      '628111111111@s.whatsapp.net',
    ]);
    const foreignSearch = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations?search=noted',
      headers: { authorization: 'Bearer test', 'x-test-company': 'foreign' },
    });
    expect(foreignSearch.json().data).toEqual([]);
    providerChats[1]!.last_message_time = 'not-a-date';
    await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    const invalidChatTimestamp = await db('whatsapp_conversations')
      .where({ id: conversationId, company_id: companyId })
      .first();
    expect(invalidChatTimestamp.last_message_at).toBe('2026-10-23T11:06:00.000Z');
    const firstHistoryRequest = providerMessageRequests.find(
      (url) => url.searchParams.get('limit') === '100' && url.searchParams.get('offset') === '0'
    );
    expect(firstHistoryRequest).toBeTruthy();
    const olderPage = await app.inject({
      method: 'GET',
      url: `/whatsapp/conversations/${conversationId}/messages?limit=1&offset=1`,
      headers: { authorization: 'Bearer test' },
    });
    expect(olderPage.json().data).toHaveLength(1);
    expect(olderPage.json().data[0].content).toBe('See this');
    const olderHistoryRequest = providerMessageRequests.find(
      (url) => url.searchParams.get('limit') === '1' && url.searchParams.get('offset') === '1'
    );
    expect(olderHistoryRequest).toBeTruthy();
    await app.inject({
      method: 'GET',
      url: `/whatsapp/conversations/${conversationId}/messages?limit=50&offset=0`,
      headers: { authorization: 'Bearer test' },
    });
    const incrementalHistoryRequest = providerMessageRequests.find((url) =>
      url.searchParams.has('start_time')
    );
    expect(incrementalHistoryRequest?.searchParams.get('start_time')).toBe(
      '2026-10-23T10:56:00.000Z'
    );
    expect(messages.json().data[1]).toMatchObject({
      direction: 'inbound',
      message_type: 'image',
      sender_jid: '628222222222@s.whatsapp.net',
      media_file_name: 'incoming.png',
    });
    const imageId = messages.json().data[1].id;
    const image = await app.inject({
      method: 'GET',
      url: `/whatsapp/media/${imageId}`,
      headers: { authorization: 'Bearer test' },
    });
    expect(image.statusCode).toBe(200);
    expect(image.headers['content-type']).toContain('image/png');
    expect(image.headers['content-disposition']).toMatch(/^inline;/u);
    expect(image.headers['content-security-policy']).toContain("default-src 'none'; sandbox");
    expect(image.headers['x-content-type-options']).toBe('nosniff');
    expect(image.body).toBe(pngFixture().toString());
    const mediaAudit = await db('audit_logs')
      .where({
        model: 'whatsapp.message',
        record_id: imageId,
        operation: 'media_access',
      })
      .first();
    expect(JSON.parse(mediaAudit.changes)).toEqual({ area: 'whatsapp', company_id: companyId });
    expect(mediaAudit.changes).not.toContain('628');

    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/whatsapp/conversations/${conversationId}/messages`,
          headers: { authorization: 'Bearer test', 'x-test-company': 'foreign' },
        })
      ).statusCode
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/whatsapp/conversations',
          headers: { authorization: 'Bearer test', 'x-test-company': 'foreign' },
        })
      ).json().data
    ).toEqual([]);
  });

  it('fills an unopened conversation preview from GoWA once and reuses the cache', async () => {
    await connectAndMarkReady();
    const jid = '628111111111@s.whatsapp.net';
    const timestamp = '2026-10-24T10:00:00.000Z';
    providerChats = [{ jid, name: 'Never opened', last_message_time: timestamp }];
    providerMessages = [
      {
        id: 'unopened-latest-message',
        chat_jid: jid,
        content: 'Preview from latest message',
        timestamp,
        is_from_me: false,
        media_type: 'text',
      },
    ];

    const first = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    expect(first.json().data[0]).toMatchObject({
      jid,
      last_message: 'Preview from latest message',
      last_message_at: timestamp,
    });
    expect(
      providerMessageRequests.filter((url) => url.searchParams.get('limit') === '100')
    ).toHaveLength(1);

    const second = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    expect(second.json().data[0].last_message).toBe('Preview from latest message');
    expect(
      providerMessageRequests.filter((url) => url.searchParams.get('limit') === '100')
    ).toHaveLength(1);
  });

  it('bulk syncs a 100-chat page across multiple company inboxes with one conversation write per company', async () => {
    const companyIds: number[] = [companyId];
    for (let index = 0; index < 9; index += 1) {
      const [company] = await db('companies')
        .insert({ name: `WhatsApp load fixture ${index}-${randomUUID()}`, timezone: 'UTC' })
        .returning(['id']);
      const id = Number(company.id);
      companyIds.push(id);
      loadFixtureCompanyIds.push(id);
      await db('whatsapp_accounts').insert({
        company_id: id,
        status: 'connected',
        gateway_device_id: `moonwitness-company-${id}`,
      });
    }
    await db('whatsapp_accounts').insert({
      company_id: companyId,
      status: 'connected',
      gateway_device_id: `moonwitness-company-${companyId}`,
    });
    providerConnected = true;
    providerChats = Array.from({ length: 100 }, (_, index) => ({
      jid: `628${String(index).padStart(9, '0')}@s.whatsapp.net`,
      name: `Load fixture ${index}`,
    }));
    let conversationWrites = 0;
    const queryListener = (query: { sql: string }) => {
      const sql = query.sql.toLowerCase();
      if (sql.includes('insert into') && sql.includes('whatsapp_conversations'))
        conversationWrites += 1;
    };
    db.on('query', queryListener);
    try {
      const startedAt = performance.now();
      const responses = await Promise.all(
        companyIds.map((id) =>
          app.inject({
            method: 'GET',
            url: '/whatsapp/conversations',
            headers: {
              authorization: 'Bearer test',
              'x-test-company': String(id),
            },
          })
        )
      );
      const elapsedMs = performance.now() - startedAt;
      expect(elapsedMs).toBeLessThan(30_000);
      for (const response of responses) {
        expect(response.statusCode).toBe(200);
        expect(response.json().data).toHaveLength(50);
      }
    } finally {
      db.removeListener('query', queryListener);
    }
    expect(conversationWrites).toBe(companyIds.length);
    for (const id of companyIds) {
      await expect(db('whatsapp_conversations').where({ company_id: id })).resolves.toHaveLength(
        100
      );
    }
  });

  it('sends text to a group and media to a private chat through GoWA, and reports upstream failures', async () => {
    await connectAndMarkReady();
    providerChats = [
      {
        jid: '628111111111@s.whatsapp.net',
        name: 'Private',
        last_message_time: '2026-10-23T10:00:00Z',
      },
      { jid: '123456@g.us', name: 'Team', last_message_time: '2026-10-23T11:00:00Z' },
    ];
    const inbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    const groupId = inbox.json().data.find((chat: { is_group: boolean }) => chat.is_group)
      .id as number;
    await db('whatsapp_conversations')
      .where({ id: groupId, company_id: companyId })
      .update({
        group_participant_count: 2,
        group_metadata_synced_at: new Date().toISOString(),
        group_participants_json: JSON.stringify([
          {
            jid: '628111111111@s.whatsapp.net',
            phone_number: '628111111111@s.whatsapp.net',
            display_name: 'Rani',
          },
        ]),
      });
    const mentionGroupSnapshot = await db('whatsapp_conversations')
      .where({ id: groupId, company_id: companyId })
      .first(
        'is_group',
        'group_participant_count',
        'group_participants_json',
        'group_metadata_synced_at'
      );
    expect(mentionGroupSnapshot.is_group).toBeTruthy();
    expect(mentionGroupSnapshot.group_metadata_synced_at).toBeTruthy();
    const privateId = inbox.json().data.find((chat: { is_group: boolean }) => !chat.is_group)
      .id as number;

    const textIdempotencyKey = randomUUID();
    const sentText = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${groupId}/messages`,
      headers: { authorization: 'Bearer test', 'idempotency-key': textIdempotencyKey },
      payload: { content: 'Group message', mentions: JSON.stringify(['628111111111']) },
    });
    expect(sentText.statusCode, JSON.stringify(sentText.json())).toBe(202);
    expect(sentText.json().data).toMatchObject({
      external_id: expect.stringContaining('pending:'),
      direction: 'outbound',
      content: 'Group message',
      status: 'queued',
    });
    const changedMentionReplay = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${groupId}/messages`,
      headers: { authorization: 'Bearer test', 'idempotency-key': textIdempotencyKey },
      payload: { content: 'Group message', mentions: JSON.stringify(['@everyone']) },
    });
    expect(changedMentionReplay.statusCode).toBe(409);
    expect(failTextSend).toBe(false);
    const textMessageId = sentText.json().data.id as number;
    const textEvent = await db('outbox_events')
      .where({ aggregate_id: textMessageId, event_type: 'whatsapp.message.send' })
      .first();
    expect(JSON.parse(textEvent.payload)).toMatchObject({
      message_id: textMessageId,
      mentions: ['628111111111'],
    });
    const nonMemberMention = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${groupId}/messages`,
      headers: { authorization: 'Bearer test', 'idempotency-key': randomUUID() },
      payload: { content: 'Invalid mention', mentions: JSON.stringify(['628199999999']) },
    });
    expect(nonMemberMention.statusCode).toBe(400);
    const unregister = registerWhatsAppOutboxConsumer(storage);
    await dispatchOneOutboxEvent('whatsapp-route-test-worker');
    unregister();
    expect((await db('whatsapp_messages').where({ id: textMessageId }).first()).status).toBe(
      'sent'
    );
    expect((await db('outbox_events').where({ id: textEvent.id }).first()).status).toBe(
      'published'
    );
    expect(providerTextSendBodies.at(-1)).toMatchObject({ mentions: ['628111111111'] });

    const groupImageUpload = multipartPayload(
      { content: 'Photo with mention', mentions: JSON.stringify(['628111111111']) },
      { name: 'group.png', mime: 'image/png', bytes: pngFixture() }
    );
    const groupImage = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${groupId}/messages`,
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': randomUUID(),
        'content-type': groupImageUpload.contentType,
      },
      payload: groupImageUpload.payload,
    });
    expect(groupImage.statusCode, JSON.stringify(groupImage.json())).toBe(202);
    const groupImageEvent = await db('outbox_events')
      .where({ aggregate_id: groupImage.json().data.id, event_type: 'whatsapp.message.send' })
      .first();
    const groupImagePayload = JSON.parse(groupImageEvent.payload) as {
      mentions: string[];
    };
    await dispatchQueuedWhatsAppMessage(
      groupImage.json().data.id,
      companyId,
      groupImageEvent.id,
      storage,
      undefined,
      groupImagePayload.mentions
    );
    expect(providerImageMentions).toEqual(['628111111111']);

    const groupVideoUpload = multipartPayload(
      { content: 'Video with mention', mentions: JSON.stringify(['628111111111']) },
      { name: 'group.mp4', mime: 'video/mp4', bytes: Buffer.from('0000ftypisom') }
    );
    const groupVideo = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${groupId}/messages`,
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': randomUUID(),
        'content-type': groupVideoUpload.contentType,
      },
      payload: groupVideoUpload.payload,
    });
    expect(groupVideo.statusCode, JSON.stringify(groupVideo.json())).toBe(202);
    const groupVideoEvent = await db('outbox_events')
      .where({ aggregate_id: groupVideo.json().data.id, event_type: 'whatsapp.message.send' })
      .first();
    const groupVideoPayload = JSON.parse(groupVideoEvent.payload) as { mentions: string[] };
    await dispatchQueuedWhatsAppMessage(
      groupVideo.json().data.id,
      companyId,
      groupVideoEvent.id,
      storage,
      undefined,
      groupVideoPayload.mentions
    );
    expect(providerVideoMentions).toEqual(['628111111111']);

    const groupDocumentUpload = multipartPayload(
      { content: 'Document with mention', mentions: JSON.stringify(['628111111111']) },
      {
        name: 'group.pdf',
        mime: 'application/pdf',
        bytes: Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF'),
      }
    );
    const groupDocument = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${groupId}/messages`,
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': randomUUID(),
        'content-type': groupDocumentUpload.contentType,
      },
      payload: groupDocumentUpload.payload,
    });
    expect(groupDocument.statusCode, JSON.stringify(groupDocument.json())).toBe(202);
    const groupDocumentEvent = await db('outbox_events')
      .where({ aggregate_id: groupDocument.json().data.id, event_type: 'whatsapp.message.send' })
      .first();
    const groupDocumentPayload = JSON.parse(groupDocumentEvent.payload) as { mentions: string[] };
    await dispatchQueuedWhatsAppMessage(
      groupDocument.json().data.id,
      companyId,
      groupDocumentEvent.id,
      storage,
      undefined,
      groupDocumentPayload.mentions
    );
    expect(providerFileMentions).toEqual(['628111111111']);

    const [imageQuoteTarget] = await db('whatsapp_messages')
      .insert({
        company_id: companyId,
        account_id: await db('whatsapp_accounts')
          .where({ company_id: companyId })
          .first()
          .then((row) => row.id),
        conversation_id: privateId,
        external_id: 'private-image-quote-target',
        direction: 'inbound',
        message_type: 'text',
        content: 'Image context',
        status: 'received',
      })
      .returning(['id']);
    const imageUpload = multipartPayload(
      { content: 'Photo', reply_to_message_id: String(imageQuoteTarget.id) },
      { name: 'test.png', mime: 'image/png', bytes: pngFixture() }
    );
    const imageIdempotencyKey = randomUUID();
    const sentImage = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${privateId}/messages`,
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': imageIdempotencyKey,
        'content-type': imageUpload.contentType,
      },
      payload: imageUpload.payload,
    });
    expect(sentImage.statusCode).toBe(202);
    expect(sentImage.json().data).toMatchObject({
      message_type: 'image',
      media_file_name: 'test.png',
      status: 'queued',
    });
    const imageMessageId = sentImage.json().data.id as number;
    const imageRetryUpload = multipartPayload(
      { content: 'Photo', reply_to_message_id: String(imageQuoteTarget.id) },
      { name: 'test.png', mime: 'image/png', bytes: pngFixture() }
    );
    const retriedImage = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${privateId}/messages`,
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': imageIdempotencyKey,
        'content-type': imageRetryUpload.contentType,
      },
      payload: imageRetryUpload.payload,
    });
    expect(retriedImage.statusCode).toBe(202);
    expect(retriedImage.json().data.id).toBe(imageMessageId);
    expect(
      await db('whatsapp_messages').where({
        company_id: companyId,
        idempotency_key: imageIdempotencyKey,
      })
    ).toHaveLength(1);
    const imageEvent = await db('outbox_events')
      .where({ aggregate_id: imageMessageId, event_type: 'whatsapp.message.send' })
      .first();
    await dispatchQueuedWhatsAppMessage(imageMessageId, companyId, imageEvent.id, storage);
    expect(providerImageReplyIds.at(-1)).toBe('private-image-quote-target');
    expect((await db('whatsapp_messages').where({ id: imageMessageId }).first()).status).toBe(
      'sent'
    );
    const media = await app.inject({
      method: 'GET',
      url: `/whatsapp/media/${sentImage.json().data.id}`,
      headers: { authorization: 'Bearer test' },
    });
    expect(media.body).toBe(pngFixture().toString());

    const audioUpload = multipartPayload(
      { content: 'Voice caption' },
      { name: 'voice.ogg', mime: 'audio/ogg', bytes: Buffer.from('OggSvoice-fixture') }
    );
    const sentAudio = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${privateId}/messages`,
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': randomUUID(),
        'content-type': audioUpload.contentType,
      },
      payload: audioUpload.payload,
    });
    expect(sentAudio.statusCode).toBe(202);
    const audioMessageId = sentAudio.json().data.id as number;
    const audioEvent = await db('outbox_events')
      .where({ aggregate_id: audioMessageId, event_type: 'whatsapp.message.send' })
      .first();
    await dispatchQueuedWhatsAppMessage(audioMessageId, companyId, audioEvent.id, storage);
    expect(providerAudioSendCount).toBe(1);
    expect(providerAudioSendFields).toEqual(['phone', 'caption', 'audio']);
    expect(providerAudioCaption).toBe('Voice caption');
    expect((await db('whatsapp_messages').where({ id: audioMessageId }).first()).status).toBe(
      'sent'
    );

    const documentUpload = multipartPayload(
      { content: 'Statement caption' },
      {
        name: 'statement.pdf',
        mime: 'application/pdf',
        bytes: Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF'),
      }
    );
    const sentDocument = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${privateId}/messages`,
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': randomUUID(),
        'content-type': documentUpload.contentType,
      },
      payload: documentUpload.payload,
    });
    expect(sentDocument.statusCode).toBe(202);
    const documentMessageId = sentDocument.json().data.id as number;
    const documentEvent = await db('outbox_events')
      .where({ aggregate_id: documentMessageId, event_type: 'whatsapp.message.send' })
      .first();
    await dispatchQueuedWhatsAppMessage(documentMessageId, companyId, documentEvent.id, storage);
    expect(providerFileSendCount).toBe(2);
    expect(providerFileSendFields).toEqual(['phone', 'caption', 'file']);
    expect(providerFileCaption).toBe('Statement caption');
    expect((await db('whatsapp_messages').where({ id: documentMessageId }).first()).status).toBe(
      'sent'
    );

    failTextSend = true;
    const failed = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${groupId}/messages`,
      headers: { authorization: 'Bearer test', 'idempotency-key': randomUUID() },
      payload: { content: 'Please fail' },
    });
    expect(failed.statusCode).toBe(202);
    const failedMessageId = failed.json().data.id as number;
    const failedEvent = await db('outbox_events')
      .where({ aggregate_id: failedMessageId, event_type: 'whatsapp.message.send' })
      .first();
    await dispatchQueuedWhatsAppMessage(failedMessageId, companyId, failedEvent.id, storage);
    expect((await db('whatsapp_messages').where({ id: failedMessageId }).first()).status).toBe(
      'unknown'
    );
    const foreign = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${groupId}/messages`,
      headers: {
        authorization: 'Bearer test',
        'x-test-company': 'foreign',
        'idempotency-key': randomUUID(),
      },
      payload: { content: 'Tenant isolation' },
    });
    expect(foreign.statusCode).toBe(404);
  });

  it('blocks infected outbound media and fails closed if the malware scanner is unavailable', async () => {
    await connectAndMarkReady();
    providerChats = [
      {
        jid: '628111111111@s.whatsapp.net',
        name: 'Malware test contact',
        last_message_time: '2026-10-24T10:00:00Z',
      },
    ];
    const inbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    const conversationId = inbox.json().data[0].id as number;
    const infectedPayload = multipartPayload(
      { content: 'Please inspect this file' },
      {
        name: 'sample.bin',
        mime: 'application/octet-stream',
        bytes: Buffer.from('EICAR-TEST-FILE'),
      }
    );
    scanAsInfected = true;
    const infected = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': randomUUID(),
        'content-type': infectedPayload.contentType,
      },
      payload: infectedPayload.payload,
    });
    expect(infected.statusCode).toBe(422);
    expect(infected.json().error).toContain('malware scan');
    expect(stored.size).toBe(0);
    expect(await db('outbox_events').where({ event_type: 'whatsapp.message.send' })).toHaveLength(
      0
    );

    scanAsInfected = false;
    scannerUnavailable = true;
    const unavailablePayload = multipartPayload(
      { content: 'Retry safely' },
      { name: 'sample.bin', mime: 'application/octet-stream', bytes: Buffer.from('clean test') }
    );
    const unavailable = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': randomUUID(),
        'content-type': unavailablePayload.contentType,
      },
      payload: unavailablePayload.payload,
    });
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json().error).toContain('malware scanning');
    expect(stored.size).toBe(0);
    expect(await db('outbox_events').where({ event_type: 'whatsapp.message.send' })).toHaveLength(
      0
    );
  });

  it('quarantines infected inbound media before linking it to a downloadable message', async () => {
    const accountId = await connectAndMarkReady();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111111111@s.whatsapp.net',
        name: 'Malware test contact',
        is_group: false,
      })
      .returning(['id']);
    const [message] = await db('whatsapp_messages')
      .insert({
        company_id: companyId,
        account_id: accountId,
        conversation_id: conversation.id,
        external_id: 'incoming-image',
        direction: 'inbound',
        message_type: 'image',
        content: '',
        status: 'received',
        media_scan_status: 'pending',
      })
      .returning(['id']);
    providerDownloadBytes = Buffer.from('EICAR-TEST-FILE');

    const infected = await app.inject({
      method: 'GET',
      url: `/whatsapp/media/${message.id}`,
      headers: { authorization: 'Bearer test' },
    });
    expect(infected.statusCode).toBe(410);
    expect(stored.size).toBe(0);
    const blockedRow = await db('whatsapp_messages').where({ id: message.id }).first();
    expect(blockedRow).toMatchObject({ media_scan_status: 'infected', media_key: null });

    const repeat = await app.inject({
      method: 'GET',
      url: `/whatsapp/media/${message.id}`,
      headers: { authorization: 'Bearer test' },
    });
    expect(repeat.statusCode).toBe(410);
    expect(stored.size).toBe(0);
  });

  it('redownloads inbound media from GoWA when the cached attachment object is missing', async () => {
    const accountId = await connectAndMarkReady();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111111111@s.whatsapp.net',
        name: 'Missing cached media contact',
        is_group: false,
      })
      .returning(['id']);
    const missingKey = 'missing-cached-whatsapp-media';
    const [message] = await db('whatsapp_messages')
      .insert({
        company_id: companyId,
        account_id: accountId,
        conversation_id: conversation.id,
        external_id: 'incoming-image-missing-cache',
        direction: 'inbound',
        message_type: 'image',
        content: '',
        status: 'received',
        media_key: missingKey,
        media_mime_type: 'image/png',
        media_scan_status: 'pending',
      })
      .returning(['id']);
    const expectedBytes = Buffer.from(providerDownloadBytes);

    const media = await app.inject({
      method: 'GET',
      url: `/whatsapp/media/${message.id}`,
      headers: { authorization: 'Bearer test' },
    });

    expect(media.statusCode).toBe(200);
    expect(media.rawPayload).toEqual(expectedBytes);
    expect(stored.has(missingKey)).toBe(false);
    expect(stored.size).toBe(1);
    const refreshed = await db('whatsapp_messages').where({ id: message.id }).first();
    expect(refreshed).toMatchObject({ media_scan_status: 'clean', media_mime_type: 'image/png' });
    expect(refreshed.media_key).not.toBe(missingKey);
  });

  it('keeps inbound media blocked when the cache object exists but malware scanning fails', async () => {
    const accountId = await connectAndMarkReady();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111111111@s.whatsapp.net',
        name: 'Scanner failure contact',
        is_group: false,
      })
      .returning(['id']);
    const cachedKey = 'cached-whatsapp-media-scanner-failure';
    stored.set(cachedKey, Buffer.from(providerDownloadBytes));
    const [message] = await db('whatsapp_messages')
      .insert({
        company_id: companyId,
        account_id: accountId,
        conversation_id: conversation.id,
        external_id: 'incoming-image-scanner-failure',
        direction: 'inbound',
        message_type: 'image',
        content: '',
        status: 'received',
        media_key: cachedKey,
        media_mime_type: 'image/png',
        media_scan_status: 'pending',
      })
      .returning(['id']);
    scannerUnavailable = true;

    const media = await app.inject({
      method: 'GET',
      url: `/whatsapp/media/${message.id}`,
      headers: { authorization: 'Bearer test' },
    });

    expect(media.statusCode).toBe(503);
    expect(media.json().error).toContain('malware scanning');
    expect(providerDownloadBytes).not.toEqual(media.rawPayload);
    expect(stored.has(cachedKey)).toBe(true);
    expect(await db('whatsapp_messages').where({ id: message.id }).first()).toMatchObject({
      media_key: cachedKey,
      media_scan_status: 'pending',
    });
  });

  it('creates and caches company-scoped image thumbnails and video posters', async () => {
    const accountId = await connectAndMarkReady();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111111111@s.whatsapp.net',
        name: 'Preview test contact',
        is_group: false,
      })
      .returning(['id']);
    const [image] = await db('whatsapp_messages')
      .insert({
        company_id: companyId,
        account_id: accountId,
        conversation_id: conversation.id,
        external_id: 'incoming-image-preview',
        direction: 'inbound',
        message_type: 'image',
        content: '',
        status: 'received',
        media_scan_status: 'pending',
      })
      .returning(['id']);
    providerDownloadBytes = await sharp({
      create: { width: 1, height: 1, channels: 4, background: '#ff0000' },
    })
      .png()
      .toBuffer();

    const imageThumbnail = await app.inject({
      method: 'GET',
      url: `/whatsapp/media/${image.id}/thumbnail`,
      headers: { authorization: 'Bearer test' },
    });
    expect(imageThumbnail.statusCode).toBe(200);
    expect(imageThumbnail.headers['content-type']).toContain('image/webp');
    expect(imageThumbnail.headers['x-original-content-type']).toBe('image/png');
    expect(imageThumbnail.rawPayload.subarray(0, 4).toString()).toBe('RIFF');
    const imageRow = await db('whatsapp_messages').where({ id: image.id }).first();
    expect(imageRow).toMatchObject({ media_scan_status: 'clean' });
    expect(imageRow.media_thumbnail_key).toMatch(/^[0-9a-f-]{36}$/u);
    expect(stored.size).toBe(2);
    const imageStreamReads = streamGetCount;

    const cachedImageThumbnail = await app.inject({
      method: 'GET',
      url: `/whatsapp/media/${image.id}/thumbnail`,
      headers: { authorization: 'Bearer test' },
    });
    expect(cachedImageThumbnail.statusCode).toBe(200);
    expect(cachedImageThumbnail.rawPayload).toEqual(imageThumbnail.rawPayload);
    expect(streamGetCount).toBe(imageStreamReads);

    const foreign = await app.inject({
      method: 'GET',
      url: `/whatsapp/media/${image.id}/thumbnail`,
      headers: { authorization: 'Bearer test', 'x-test-company': 'foreign' },
    });
    expect(foreign.statusCode).toBe(404);

    const [video] = await db('whatsapp_messages')
      .insert({
        company_id: companyId,
        account_id: accountId,
        conversation_id: conversation.id,
        external_id: 'incoming-video-preview',
        direction: 'inbound',
        message_type: 'video',
        content: '',
        status: 'received',
        media_scan_status: 'pending',
      })
      .returning(['id']);
    providerDownloadBytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00]);
    const videoPoster = await app.inject({
      method: 'GET',
      url: `/whatsapp/media/${video.id}/thumbnail`,
      headers: { authorization: 'Bearer test' },
    });
    expect(videoPoster.statusCode).toBe(200);
    expect(videoPoster.headers['content-type']).toContain('image/jpeg');
    expect(videoPoster.headers['x-original-content-type']).toBe('video/webm');
    expect(videoPosterCallCount).toBe(1);
  });

  it('queues a company-scoped forward and uses GoWA source IDs instead of re-uploading media', async () => {
    const accountId = await connectAndMarkReady();
    providerChats = [
      { jid: '123456@g.us', name: 'Forward source', is_group: true },
      { jid: '628111111111@s.whatsapp.net', name: 'Forward destination' },
    ];
    const inbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    const sourceConversationId = inbox
      .json()
      .data.find((chat: { is_group: boolean }) => chat.is_group).id as number;
    const destination = inbox.json().data.find((chat: { is_group: boolean }) => !chat.is_group);
    const [source] = await db('whatsapp_messages')
      .insert({
        company_id: companyId,
        account_id: accountId,
        conversation_id: sourceConversationId,
        external_id: 'source-provider-image-id',
        direction: 'inbound',
        message_type: 'image',
        content: 'Image from group',
        status: 'received',
        media_mime_type: 'image/png',
        media_file_name: 'source.png',
      })
      .returning(['id']);

    const headers = { authorization: 'Bearer test', 'idempotency-key': randomUUID() };
    const forwarded = await app.inject({
      method: 'POST',
      url: `/whatsapp/messages/${source.id}/forward`,
      headers,
      payload: { conversation_id: destination.id },
    });
    expect(forwarded.statusCode).toBe(202);
    expect(forwarded.json().data).toMatchObject({
      direction: 'outbound',
      message_type: 'image',
      media_file_name: 'source.png',
      is_forwarded: true,
      status: 'queued',
    });
    const forwardedId = forwarded.json().data.id as number;
    const duplicate = await app.inject({
      method: 'POST',
      url: `/whatsapp/messages/${source.id}/forward`,
      headers,
      payload: { conversation_id: destination.id },
    });
    expect(duplicate.statusCode).toBe(202);
    expect(duplicate.json().data.id).toBe(forwardedId);
    const event = await db('outbox_events')
      .where({ aggregate_id: forwardedId, event_type: 'whatsapp.message.send' })
      .first();
    await dispatchQueuedWhatsAppMessage(forwardedId, companyId, event.id, storage);
    expect(providerForwardRequests).toEqual([
      {
        sourceId: 'source-provider-image-id',
        body: { phone: '628111111111@s.whatsapp.net' },
      },
    ]);
    expect((await db('whatsapp_messages').where({ id: forwardedId }).first()).status).toBe('sent');

    const [foreignAccount] = await db('whatsapp_accounts')
      .insert({
        company_id: foreignCompanyId,
        status: 'connected',
        gateway_device_id: 'foreign-device',
      })
      .returning(['id']);
    const [foreignConversation] = await db('whatsapp_conversations')
      .insert({
        company_id: foreignCompanyId,
        account_id: foreignAccount.id,
        jid: '628999999999@s.whatsapp.net',
        name: 'Foreign destination',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const [foreignSource] = await db('whatsapp_messages')
      .insert({
        company_id: foreignCompanyId,
        account_id: foreignAccount.id,
        conversation_id: foreignConversation.id,
        external_id: 'foreign-source-id',
        direction: 'inbound',
        message_type: 'text',
        content: 'Foreign message',
        status: 'received',
      })
      .returning(['id']);
    const foreignForward = await app.inject({
      method: 'POST',
      url: `/whatsapp/messages/${foreignSource.id}/forward`,
      headers: { authorization: 'Bearer test', 'idempotency-key': randomUUID() },
      payload: { conversation_id: destination.id },
    });
    expect(foreignForward.statusCode).toBe(404);
    expect(providerForwardRequests).toHaveLength(1);
  });

  it('imports message reactions and applies a company-scoped reaction through GoWA', async () => {
    const accountId = await connectAndMarkReady();
    const jid = '628111111111@s.whatsapp.net';
    const groupJid = '123456@g.us';
    providerChats = [
      { jid, name: 'Reaction chat', last_message_time: '2026-10-24T10:00:00Z' },
      { jid: groupJid, name: 'Reaction group', last_message_time: '2026-10-24T09:00:00Z' },
    ];
    providerMessages = [
      {
        id: 'provider-message-to-react',
        chat_jid: jid,
        content: 'A message with a reaction',
        timestamp: '2026-10-24T10:00:00Z',
        is_from_me: false,
        media_type: 'text',
        reactions: [
          {
            emoji: '👀',
            sender_jid: '628222222222@s.whatsapp.net',
            sender_display_name: 'Other participant',
            is_from_me: false,
            timestamp: '2026-10-24T10:01:00Z',
          },
        ],
      },
    ];
    const inbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    const conversationId = inbox
      .json()
      .data.find((conversation: { jid: string }) => conversation.jid === jid).id as number;
    const history = await app.inject({
      method: 'GET',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: { authorization: 'Bearer test' },
    });
    expect(history.statusCode).toBe(200);
    const source = history.json().data[0];
    expect(source, JSON.stringify(history.json())).toBeDefined();
    expect(source.reactions).toEqual([expect.objectContaining({ emoji: '👀', is_from_me: false })]);

    const reaction = await app.inject({
      method: 'POST',
      url: `/whatsapp/messages/${source.id}/reaction`,
      headers: { authorization: 'Bearer test' },
      payload: { emoji: '👍' },
    });
    expect(reaction.statusCode).toBe(200);
    expect(reaction.json().data.reactions).toEqual([
      expect.objectContaining({ emoji: '👀', is_from_me: false }),
      expect.objectContaining({ emoji: '👍', is_from_me: true }),
    ]);
    expect(providerReactionRequests).toEqual([
      {
        messageId: 'provider-message-to-react',
        body: { phone: jid, emoji: '👍' },
      },
    ]);
    const stored = await db('whatsapp_messages')
      .where({ id: source.id, company_id: companyId })
      .first();
    expect(JSON.parse(stored.reactions)).toHaveLength(2);

    const groupConversationId = inbox
      .json()
      .data.find((conversation: { jid: string }) => conversation.jid === groupJid).id as number;
    const [groupMessage] = await db('whatsapp_messages')
      .insert({
        company_id: companyId,
        account_id: accountId,
        conversation_id: groupConversationId,
        external_id: 'provider-group-message-to-react',
        direction: 'outbound',
        message_type: 'text',
        content: 'A group message',
        status: 'sent',
      })
      .returning(['id']);
    const groupReaction = await app.inject({
      method: 'POST',
      url: `/whatsapp/messages/${groupMessage.id}/reaction`,
      headers: { authorization: 'Bearer test' },
      payload: { emoji: '❤️' },
    });
    expect(groupReaction.statusCode).toBe(200);

    const invalid = await app.inject({
      method: 'POST',
      url: `/whatsapp/messages/${source.id}/reaction`,
      headers: { authorization: 'Bearer test' },
      payload: { emoji: 'not an emoji' },
    });
    expect(invalid.statusCode).toBe(400);
    expect(providerReactionRequests).toHaveLength(2);
    expect(providerReactionRequests[1]).toEqual({
      messageId: 'provider-group-message-to-react',
      body: { phone: groupJid, emoji: '❤️' },
    });

    const foreignAccount = await db('whatsapp_accounts')
      .insert({
        company_id: foreignCompanyId,
        status: 'connected',
        gateway_device_id: 'foreign-device',
      })
      .returning(['id']);
    const [foreignConversation] = await db('whatsapp_conversations')
      .insert({
        company_id: foreignCompanyId,
        account_id: foreignAccount[0].id,
        jid: '628999999999@s.whatsapp.net',
        name: 'Foreign conversation',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const [foreignMessage] = await db('whatsapp_messages')
      .insert({
        company_id: foreignCompanyId,
        account_id: foreignAccount[0].id,
        conversation_id: foreignConversation.id,
        external_id: 'foreign-message-id',
        direction: 'inbound',
        message_type: 'text',
        content: 'Foreign message',
        status: 'received',
      })
      .returning(['id']);
    const crossCompany = await app.inject({
      method: 'POST',
      url: `/whatsapp/messages/${foreignMessage.id}/reaction`,
      headers: { authorization: 'Bearer test' },
      payload: { emoji: '❤️' },
    });
    expect(crossCompany.statusCode).toBe(404);
    expect(providerReactionRequests).toHaveLength(2);
    expect(accountId).toBeGreaterThan(0);
  });

  it('edits recent own text and revokes own messages only within the active company', async () => {
    const accountId = await connectAndMarkReady();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111111111@s.whatsapp.net',
        name: 'Mutation chat',
        is_group: false,
        unread_count: 0,
        last_message: 'Before edit',
      })
      .returning(['id']);
    const [message] = await db('whatsapp_messages')
      .insert({
        company_id: companyId,
        account_id: accountId,
        conversation_id: conversation.id,
        external_id: 'provider-message-edit-revoke',
        direction: 'outbound',
        message_type: 'text',
        content: 'Before edit',
        status: 'sent',
        create_date: new Date().toISOString(),
      })
      .returning(['id']);

    const edited = await app.inject({
      method: 'POST',
      url: `/whatsapp/messages/${message.id}/edit`,
      headers: { authorization: 'Bearer test' },
      payload: { content: 'After edit' },
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json().data).toMatchObject({ content: 'After edit', is_edited: true });
    expect(providerMessageMutationRequests[0]).toEqual({
      operation: 'update',
      messageId: 'provider-message-edit-revoke',
      body: { phone: '628111111111@s.whatsapp.net', message: 'After edit' },
    });
    const editedRecord = await db('whatsapp_messages').where({ id: message.id }).first();
    expect(editedRecord.content).toBe('After edit');
    expect(Boolean(editedRecord.is_edited)).toBe(true);
    expect(Boolean(editedRecord.is_deleted)).toBe(false);

    const revoked = await app.inject({
      method: 'POST',
      url: `/whatsapp/messages/${message.id}/revoke`,
      headers: { authorization: 'Bearer test' },
    });
    expect(revoked.statusCode).toBe(200);
    expect(providerMessageMutationRequests[1]).toEqual({
      operation: 'revoke',
      messageId: 'provider-message-edit-revoke',
      body: { phone: '628111111111@s.whatsapp.net' },
    });
    const revokedRecord = await db('whatsapp_messages').where({ id: message.id }).first();
    expect(revokedRecord.content).toBe('This message was deleted');
    expect(Boolean(revokedRecord.is_deleted)).toBe(true);
    expect(
      (await db('whatsapp_conversations').where({ id: conversation.id }).first()).last_message
    ).toBe('This message was deleted');

    const [inbound] = await db('whatsapp_messages')
      .insert({
        company_id: companyId,
        account_id: accountId,
        conversation_id: conversation.id,
        external_id: 'provider-inbound-cannot-edit',
        direction: 'inbound',
        message_type: 'text',
        content: 'Customer message',
        status: 'received',
      })
      .returning(['id']);
    const inboundEdit = await app.inject({
      method: 'POST',
      url: `/whatsapp/messages/${inbound.id}/edit`,
      headers: { authorization: 'Bearer test' },
      payload: { content: 'Attempted edit' },
    });
    const inboundRevoke = await app.inject({
      method: 'POST',
      url: `/whatsapp/messages/${inbound.id}/revoke`,
      headers: { authorization: 'Bearer test' },
    });
    expect(inboundEdit.statusCode).toBe(409);
    expect(inboundRevoke.statusCode).toBe(409);

    const [expired] = await db('whatsapp_messages')
      .insert({
        company_id: companyId,
        account_id: accountId,
        conversation_id: conversation.id,
        external_id: 'provider-old-text',
        direction: 'outbound',
        message_type: 'text',
        content: 'Too old',
        status: 'sent',
        create_date: new Date(Date.now() - 16 * 60_000).toISOString(),
      })
      .returning(['id']);
    const expiredEdit = await app.inject({
      method: 'POST',
      url: `/whatsapp/messages/${expired.id}/edit`,
      headers: { authorization: 'Bearer test' },
      payload: { content: 'Too late' },
    });
    expect(expiredEdit.statusCode).toBe(409);

    const foreignAccount = await db('whatsapp_accounts')
      .insert({
        company_id: foreignCompanyId,
        status: 'connected',
        gateway_device_id: 'foreign-device',
      })
      .returning(['id']);
    const [foreignConversation] = await db('whatsapp_conversations')
      .insert({
        company_id: foreignCompanyId,
        account_id: foreignAccount[0].id,
        jid: '628999999999@s.whatsapp.net',
        name: 'Foreign mutation',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const [foreignMessage] = await db('whatsapp_messages')
      .insert({
        company_id: foreignCompanyId,
        account_id: foreignAccount[0].id,
        conversation_id: foreignConversation.id,
        external_id: 'foreign-own-message',
        direction: 'outbound',
        message_type: 'text',
        content: 'Foreign message',
        status: 'sent',
      })
      .returning(['id']);
    const foreignEdit = await app.inject({
      method: 'POST',
      url: `/whatsapp/messages/${foreignMessage.id}/edit`,
      headers: { authorization: 'Bearer test' },
      payload: { content: 'Cross-tenant attempt' },
    });
    const foreignRevoke = await app.inject({
      method: 'POST',
      url: `/whatsapp/messages/${foreignMessage.id}/revoke`,
      headers: { authorization: 'Bearer test' },
    });
    expect(foreignEdit.statusCode).toBe(404);
    expect(foreignRevoke.statusCode).toBe(404);

    const deniedEdit = await app.inject({
      method: 'POST',
      url: `/whatsapp/messages/${message.id}/edit`,
      headers: { authorization: 'Bearer test' },
      payload: { content: 'Restore it' },
    });
    expect(deniedEdit.statusCode).toBe(409);
    expect(providerMessageMutationRequests).toHaveLength(2);
  });

  it('applies signed GoWA edit and revoke events idempotently and redacts deleted media', async () => {
    const accountId = await connectAndMarkReady();
    process.env.WHATSAPP_WEBHOOK_SECRET = 'test-gowa-webhook-secret';
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628222222222@s.whatsapp.net',
        name: 'Webhook mutation',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const [message] = await db('whatsapp_messages')
      .insert({
        company_id: companyId,
        account_id: accountId,
        conversation_id: conversation.id,
        external_id: 'provider-message-webhook-mutation',
        direction: 'outbound',
        message_type: 'text',
        content: 'Before edit',
        status: 'sent',
      })
      .returning(['id']);
    const mediaKey = `webhook-revoked-${randomUUID()}`;
    await storage.put(mediaKey, pngFixture());
    const [mediaMessage] = await db('whatsapp_messages')
      .insert({
        company_id: companyId,
        account_id: accountId,
        conversation_id: conversation.id,
        external_id: 'provider-message-webhook-delete',
        direction: 'outbound',
        message_type: 'image',
        content: 'An image',
        status: 'sent',
        media_key: mediaKey,
        media_mime_type: 'image/png',
        media_file_name: 'secret.png',
      })
      .returning(['id']);
    const postEvent = async (
      event: string,
      payload: Record<string, unknown>,
      timestamp?: string
    ) => {
      const raw = JSON.stringify({
        event,
        session_id: `moonwitness-company-${companyId}`,
        ...(timestamp ? { timestamp } : {}),
        payload,
      });
      return app.inject({
        method: 'POST',
        url: `/whatsapp/gowa/webhook/moonwitness-company-${companyId}`,
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': `sha256=${createHmac('sha256', process.env.WHATSAPP_WEBHOOK_SECRET!).update(raw).digest('hex')}`,
        },
        payload: raw,
      });
    };
    const [group] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '120363000000777@g.us',
        name: 'Group cache',
        is_group: true,
        unread_count: 0,
        group_participant_count: 1,
        group_participants_json: JSON.stringify([
          {
            jid: '628111111111@s.whatsapp.net',
            display_name: 'Cached member',
            is_admin: false,
            is_super_admin: false,
          },
        ]),
        group_metadata_synced_at: new Date().toISOString(),
      })
      .returning(['id']);
    const groupEvent = {
      chat_id: '120363000000777@g.us',
      type: 'join',
      jids: ['628222222222@s.whatsapp.net'],
    };
    const groupEventTimestamp = '2026-10-25T10:30:00.000Z';
    expect(
      (await postEvent('group.participants', groupEvent, groupEventTimestamp)).statusCode
    ).toBe(204);
    expect(
      (await postEvent('group.participants', groupEvent, groupEventTimestamp)).statusCode
    ).toBe(204);
    const storedGroupEvents = await db('whatsapp_messages').where({
      company_id: companyId,
      account_id: accountId,
      conversation_id: group.id,
      provider_type: 'group_event_join',
    });
    expect(storedGroupEvents).toHaveLength(1);
    expect(storedGroupEvents[0]).toMatchObject({
      content: '628222222222@s.whatsapp.net joined the group',
      status: 'received',
    });
    expect(new Date(storedGroupEvents[0].create_date).toISOString()).toBe(groupEventTimestamp);
    for (const [type, expectedContent] of [
      ['leave', '628222222222@s.whatsapp.net left the group'],
      ['promote', '628222222222@s.whatsapp.net became an admin'],
      ['demote', '628222222222@s.whatsapp.net is no longer an admin'],
    ]) {
      expect(
        (
          await postEvent(
            'group.participants',
            { ...groupEvent, type },
            `2026-10-25T10:30:0${type === 'leave' ? '1' : type === 'promote' ? '2' : '3'}.000Z`
          )
        ).statusCode
      ).toBe(204);
      expect(
        await db('whatsapp_messages')
          .where({ company_id: companyId, account_id: accountId, conversation_id: group.id })
          .where('provider_type', `group_event_${type}`)
          .first('content')
      ).toEqual({ content: expectedContent });
    }
    const invalidatedGroup = await db('whatsapp_conversations').where({ id: group.id }).first();
    expect(invalidatedGroup.group_metadata_synced_at).toBeNull();
    expect(JSON.parse(invalidatedGroup.group_participants_json)).toHaveLength(1);
    groupMetadataFails = true;
    const staleGroup = await app.inject({
      method: 'GET',
      url: `/whatsapp/conversations/${group.id}/group`,
      headers: { authorization: 'Bearer test' },
    });
    expect(staleGroup.statusCode).toBe(200);
    expect(staleGroup.json().data).toMatchObject({ stale: true, participant_count: 1 });
    groupMetadataFails = false;

    expect(
      (
        await postEvent('message.edited', {
          id: 'edit-event-id',
          original_message_id: 'provider-message-webhook-mutation',
          body: 'Edited caption',
        })
      ).statusCode
    ).toBe(204);
    const edited = await db('whatsapp_messages').where({ id: message.id }).first();
    expect(edited.content).toBe('Edited caption');
    expect(Boolean(edited.is_edited)).toBe(true);

    expect(
      (
        await postEvent('message.revoked', {
          id: 'revoke-event-id',
          revoked_message_id: 'provider-message-webhook-delete',
        })
      ).statusCode
    ).toBe(204);
    expect(
      (
        await postEvent('message.revoked', {
          id: 'revoke-event-id',
          revoked_message_id: 'provider-message-webhook-delete',
        })
      ).statusCode
    ).toBe(204);
    const revoked = await db('whatsapp_messages').where({ id: mediaMessage.id }).first();
    expect(Boolean(revoked.is_deleted)).toBe(true);
    expect(revoked).toMatchObject({
      content: 'This message was deleted',
      media_key: null,
      media_mime_type: null,
      media_file_name: null,
    });
    expect(await storage.get(mediaKey)).toBeNull();
    const mediaRead = await app.inject({
      method: 'GET',
      url: `/whatsapp/media/${mediaMessage.id}`,
      headers: { authorization: 'Bearer test' },
    });
    expect(mediaRead.statusCode).toBe(404);
  });

  it('stores view-once and future GoWA message types as safe non-downloadable placeholders', async () => {
    await connectAndMarkReady();
    const jid = '628444555666@s.whatsapp.net';
    providerChats = [{ jid, name: 'Safe type chat' }];
    providerMessages = [
      {
        id: 'provider-view-once-message',
        chat_jid: jid,
        media_type: 'image',
        view_once: true,
        content: 'This caption must stay hidden',
        timestamp: '2026-10-24T10:00:00Z',
        is_from_me: false,
      },
      {
        id: 'provider-future-message',
        chat_jid: jid,
        media_type: 'future_event_card',
        content: '',
        timestamp: '2026-10-24T10:01:00Z',
        is_from_me: false,
      },
    ];
    const inbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    const conversationId = inbox
      .json()
      .data.find((conversation: { jid: string }) => conversation.jid === jid).id;
    const history = await app.inject({
      method: 'GET',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: { authorization: 'Bearer test' },
    });
    expect(history.statusCode).toBe(200);
    const viewOnce = history
      .json()
      .data.find((message: { provider_type?: string }) => message.provider_type === 'view_once');
    const futureType = history
      .json()
      .data.find(
        (message: { provider_type?: string }) => message.provider_type === 'future_event_card'
      );
    expect(viewOnce).toMatchObject({
      message_type: 'text',
      provider_type: 'view_once',
      content: 'View-once media',
      media_mime_type: null,
    });
    expect(viewOnce.content).not.toContain('This caption must stay hidden');
    expect(futureType).toMatchObject({
      message_type: 'text',
      provider_type: 'future_event_card',
      content: '',
    });
    const mediaRead = await app.inject({
      method: 'GET',
      url: `/whatsapp/media/${viewOnce.id}`,
      headers: { authorization: 'Bearer test' },
    });
    expect(mediaRead.statusCode).toBe(404);
  });

  it('quotes messages within the same company conversation and forwards the provider reply id', async () => {
    await connectAndMarkReady();
    providerChats = [{ jid: '123456@g.us', name: 'Quoted group' }];
    providerMessages = [
      {
        id: 'group-original-id',
        chat_jid: '123456@g.us',
        content: 'Original group message',
        timestamp: '2026-10-24T10:00:00Z',
        is_from_me: false,
      },
      {
        id: 'group-reply-id',
        chat_jid: '123456@g.us',
        content: 'Existing quote reply',
        timestamp: '2026-10-24T10:01:00Z',
        is_from_me: false,
        context_metadata: { replied_to_id: 'group-original-id' },
      },
    ];
    const inbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    const conversationId = inbox.json().data[0].id as number;
    const history = await app.inject({
      method: 'GET',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: { authorization: 'Bearer test' },
    });
    const original = history
      .json()
      .data.find((item: { content: string }) => item.content === 'Original group message');
    const existingReply = history
      .json()
      .data.find((item: { content: string }) => item.content === 'Existing quote reply');
    expect(existingReply.reply_to).toMatchObject({
      id: original.id,
      content: 'Original group message',
    });

    const [foreignConversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: (await db('whatsapp_accounts').where({ company_id: companyId }).first()).id,
        jid: '628222222222@s.whatsapp.net',
        name: 'Other conversation',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const [foreignMessage] = await db('whatsapp_messages')
      .insert({
        company_id: companyId,
        account_id: (await db('whatsapp_accounts').where({ company_id: companyId }).first()).id,
        conversation_id: foreignConversation.id,
        external_id: 'other-conversation-message',
        direction: 'inbound',
        message_type: 'text',
        content: 'Do not quote across conversations',
        status: 'received',
      })
      .returning(['id']);
    const crossConversationQuote = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: { authorization: 'Bearer test', 'idempotency-key': randomUUID() },
      payload: { content: 'Invalid quote', reply_to_message_id: foreignMessage.id },
    });
    expect(crossConversationQuote.statusCode).toBe(404);

    const sent = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: { authorization: 'Bearer test', 'idempotency-key': randomUUID() },
      payload: { content: 'Reply from Board', reply_to_message_id: original.id },
    });
    expect(sent.statusCode).toBe(202);
    const messageId = sent.json().data.id as number;
    const event = await db('outbox_events')
      .where({ aggregate_id: messageId, event_type: 'whatsapp.message.send' })
      .first();
    await dispatchQueuedWhatsAppMessage(messageId, companyId, event.id, storage);
    expect(providerTextSendBodies.at(-1)).toMatchObject({
      phone: '123456@g.us',
      message: 'Reply from Board',
      reply_message_id: 'group-original-id',
    });
    const persisted = await db('whatsapp_messages').where({ id: messageId }).first();
    expect(persisted).toMatchObject({
      reply_to_message_id: original.id,
      reply_to_external_id: 'group-original-id',
      status: 'sent',
    });
  });

  it('keeps pre-acceptance network failures ambiguous and treats GoWA 4xx as permanent', async () => {
    await connectAndMarkReady();
    providerChats = [{ jid: '628111111111@s.whatsapp.net', name: 'Failure classes' }];
    const inbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    const conversationId = inbox.json().data[0].id as number;
    const queueMessage = async (content: string) => {
      const response = await app.inject({
        method: 'POST',
        url: `/whatsapp/conversations/${conversationId}/messages`,
        headers: { authorization: 'Bearer test', 'idempotency-key': randomUUID() },
        payload: { content },
      });
      const messageId = response.json().data.id as number;
      const event = await db('outbox_events')
        .where({ aggregate_id: messageId, event_type: 'whatsapp.message.send' })
        .first();
      return { messageId, event };
    };

    const network = await queueMessage('Network failed before acceptance');
    failTextBeforeAcceptance = true;
    await dispatchQueuedWhatsAppMessage(network.messageId, companyId, network.event.id, storage);
    const uncertain = await db('whatsapp_messages').where({ id: network.messageId }).first();
    expect(uncertain.status).toBe('unknown');
    expect(Boolean(uncertain.retryable)).toBe(false);

    const rejection = await queueMessage('Provider rejected request');
    failTextSend = true;
    textSendFailureStatus = 400;
    await dispatchQueuedWhatsAppMessage(
      rejection.messageId,
      companyId,
      rejection.event.id,
      storage
    );
    const failed = await db('whatsapp_messages').where({ id: rejection.messageId }).first();
    expect(failed.status).toBe('failed');
    expect(Boolean(failed.retryable)).toBe(false);
    expect(failed.last_error).toContain('400');
  });

  it('registers the signed receipt callback with GoWA when webhook configuration is complete', async () => {
    process.env.WHATSAPP_WEBHOOK_URL = 'https://api.moonwitness.test';
    process.env.WHATSAPP_WEBHOOK_SECRET = 'test-webhook-secret-that-is-at-least-32-chars';
    const response = await app.inject({
      method: 'POST',
      url: '/whatsapp/connect',
      headers: { authorization: 'Bearer test' },
      payload: {},
    });
    expect(response.statusCode).toBe(202);
    expect(providerWebhookUpdates).toEqual([
      {
        path: `/devices/moonwitness-company-${companyId}/webhook`,
        body: {
          webhook_url: `https://api.moonwitness.test/whatsapp/gowa/webhook/moonwitness-company-${companyId}`,
          webhook_secret: process.env.WHATSAPP_WEBHOOK_SECRET,
          webhook_events:
            'message,message.ack,message.edited,message.revoked,message.deleted,group.participants',
        },
      },
    ]);
  });

  it('queues text Status publication idempotently and keeps it out of the chat inbox', async () => {
    await connectAndMarkReady();
    const beforeConversationCount = await db('whatsapp_conversations')
      .count({ count: '*' })
      .first();
    const key = 'status-text-test-0001';
    const publish = (content: string) =>
      app.inject({
        method: 'POST',
        url: '/whatsapp/statuses',
        headers: { authorization: 'Bearer test', 'idempotency-key': key },
        payload: { content, allow_reshare: true },
      });
    const first = await publish('Status from Board');
    const duplicate = await publish('Status from Board');
    const conflict = await publish('Different status body');

    expect(first.statusCode).toBe(202);
    expect(first.json().data).toMatchObject({ status_type: 'text', status: 'queued' });
    expect(duplicate.statusCode).toBe(202);
    expect(duplicate.json().data.id).toBe(first.json().data.id);
    expect(conflict.statusCode).toBe(409);
    const statusId = Number(first.json().data.id);
    const events = await db('outbox_events').where({
      aggregate_id: statusId,
      event_type: 'whatsapp.status.publish',
    });
    expect(events).toHaveLength(1);

    const unregister = registerWhatsAppOutboxConsumer(storage);
    await dispatchOneOutboxEvent('whatsapp-status-test-worker');
    unregister();
    expect(providerTextSendBodies.at(-1)).toMatchObject({
      phone: 'status@broadcast',
      message: 'Status from Board',
      allow_reshare: true,
    });
    expect((await db('whatsapp_statuses').where({ id: statusId }).first()).status).toBe('sent');
    expect((await db('outbox_events').where({ id: events[0].id }).first()).status).toBe(
      'published'
    );
    const listed = await app.inject({
      method: 'GET',
      url: '/whatsapp/statuses',
      headers: { authorization: 'Bearer test' },
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().data).toHaveLength(1);
    const afterConversationCount = await db('whatsapp_conversations').count({ count: '*' }).first();
    expect(Number(afterConversationCount?.count)).toBe(Number(beforeConversationCount?.count));
    expect(await db('whatsapp_statuses').where({ company_id: foreignCompanyId })).toHaveLength(0);
  });

  it('queues and publishes scanned image Status media through GoWA', async () => {
    await connectAndMarkReady();
    const upload = multipartPayload(
      { content: 'Image status caption', allow_reshare: 'true' },
      { name: 'status.png', mime: 'image/png', bytes: pngFixture() }
    );
    const response = await app.inject({
      method: 'POST',
      url: '/whatsapp/statuses',
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': 'status-image-test-0001',
        'content-type': upload.contentType,
      },
      payload: upload.payload,
    });
    expect(response.statusCode, response.payload).toBe(202);
    expect(response.json().data).toMatchObject({ status_type: 'image', status: 'queued' });
    const statusId = Number(response.json().data.id);
    const unregister = registerWhatsAppOutboxConsumer(storage);
    await dispatchOneOutboxEvent('whatsapp-status-image-test-worker');
    unregister();
    expect(providerImageSendCount).toBe(1);
    expect((await db('whatsapp_statuses').where({ id: statusId }).first()).status).toBe('sent');
  });

  it('queues and publishes scanned video Status media through GoWA', async () => {
    await connectAndMarkReady();
    const upload = multipartPayload(
      { content: 'Video status caption', allow_reshare: 'false' },
      { name: 'status.mp4', mime: 'video/mp4', bytes: Buffer.from('0000ftypisom') }
    );
    const response = await app.inject({
      method: 'POST',
      url: '/whatsapp/statuses',
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': 'status-video-test-0001',
        'content-type': upload.contentType,
      },
      payload: upload.payload,
    });
    expect(response.statusCode, response.payload).toBe(202);
    expect(response.json().data).toMatchObject({ status_type: 'video', status: 'queued' });
    const statusId = Number(response.json().data.id);
    const unregister = registerWhatsAppOutboxConsumer(storage);
    await dispatchOneOutboxEvent('whatsapp-status-video-test-worker');
    unregister();
    expect(providerVideoSendCount).toBe(1);
    expect((await db('whatsapp_statuses').where({ id: statusId }).first()).status).toBe('sent');
  });

  it('rejects unsigned, malformed, unconfigured, and oversized GoWA webhook requests', async () => {
    const url = '/whatsapp/gowa/webhook/moonwitness-company-test';
    const raw = JSON.stringify({ event: 'message.ack', session_id: 'unmapped', payload: {} });
    process.env.WHATSAPP_WEBHOOK_SECRET = 'test-gowa-webhook-secret';

    const unsigned = await app.inject({
      method: 'POST',
      url,
      headers: { 'content-type': 'application/json' },
      payload: raw,
    });
    const malformed = await app.inject({
      method: 'POST',
      url,
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=not-hex' },
      payload: raw,
    });
    expect(unsigned.statusCode).toBe(401);
    expect(malformed.statusCode).toBe(401);

    delete process.env.WHATSAPP_WEBHOOK_SECRET;
    const signatureWithoutConfiguredSecret = `sha256=${createHmac('sha256', 'test-gowa-webhook-secret').update(raw).digest('hex')}`;
    const unconfigured = await app.inject({
      method: 'POST',
      url,
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': signatureWithoutConfiguredSecret,
      },
      payload: raw,
    });
    expect(unconfigured.statusCode).toBe(401);

    process.env.WHATSAPP_WEBHOOK_SECRET = 'test-gowa-webhook-secret';
    const oversized = await app.inject({
      method: 'POST',
      url,
      headers: { 'content-type': 'application/json' },
      payload: 'x'.repeat(256 * 1024 + 1),
    });
    expect(oversized.statusCode).toBe(413);
  });

  it('authenticates GoWA receipts and applies delivery states monotonically within one company', async () => {
    const accountId = await connectAndMarkReady();
    process.env.WHATSAPP_WEBHOOK_SECRET = 'test-gowa-webhook-secret';
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111111111@s.whatsapp.net',
        name: 'Receipt test',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const [outbound] = await db('whatsapp_messages')
      .insert({
        company_id: companyId,
        account_id: accountId,
        conversation_id: conversation.id,
        external_id: 'receipt-test-message',
        direction: 'outbound',
        message_type: 'text',
        content: 'receipt test',
        status: 'sent',
      })
      .returning(['id']);
    const [foreignAccount] = await db('whatsapp_accounts')
      .insert({
        company_id: foreignCompanyId,
        gateway_device_id: 'moonwitness-company-foreign',
        status: 'connected',
      })
      .returning(['id']);
    const [foreignConversation] = await db('whatsapp_conversations')
      .insert({
        company_id: foreignCompanyId,
        account_id: foreignAccount.id,
        jid: '628222222222@s.whatsapp.net',
        name: 'Foreign receipt test',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    await db('whatsapp_messages').insert({
      company_id: foreignCompanyId,
      account_id: foreignAccount.id,
      conversation_id: foreignConversation.id,
      external_id: 'receipt-test-message',
      direction: 'outbound',
      message_type: 'text',
      content: 'foreign receipt test',
      status: 'sent',
    });

    const sendReceipt = async (
      receiptType: 'delivered' | 'read',
      signatureSecret = process.env.WHATSAPP_WEBHOOK_SECRET!,
      sessionId = `moonwitness-company-${companyId}`
    ) => {
      const raw = JSON.stringify({
        event: 'message.ack',
        session_id: sessionId,
        payload: { ids: ['receipt-test-message'], receipt_type: receiptType },
      });
      return app.inject({
        method: 'POST',
        url: `/whatsapp/gowa/webhook/moonwitness-company-${companyId}`,
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': `sha256=${createHmac('sha256', signatureSecret).update(raw).digest('hex')}`,
        },
        payload: raw,
      });
    };

    expect((await sendReceipt('read', 'wrong-secret')).statusCode).toBe(401);
    expect(
      (await sendReceipt('read', process.env.WHATSAPP_WEBHOOK_SECRET!, 'another-device')).statusCode
    ).toBe(403);
    expect((await db('whatsapp_messages').where({ id: outbound.id }).first()).status).toBe('sent');
    expect((await sendReceipt('delivered')).statusCode).toBe(204);
    expect((await db('whatsapp_messages').where({ id: outbound.id }).first()).status).toBe(
      'delivered'
    );
    expect((await sendReceipt('read')).statusCode).toBe(204);
    expect((await sendReceipt('delivered')).statusCode).toBe(204);
    expect((await db('whatsapp_messages').where({ id: outbound.id }).first()).status).toBe('read');
    expect(
      (await db('whatsapp_messages').where({ company_id: foreignCompanyId }).first()).status
    ).toBe('sent');
  });

  it('ingests signed private and group message events once and keeps media on the GoWA download path', async () => {
    const accountId = await connectAndMarkReady();
    process.env.WHATSAPP_WEBHOOK_SECRET = 'test-gowa-webhook-secret';
    const postMessage = async (payload: Record<string, unknown>) => {
      const raw = JSON.stringify({
        event: 'message',
        session_id: `moonwitness-company-${companyId}`,
        payload,
      });
      return app.inject({
        method: 'POST',
        url: `/whatsapp/gowa/webhook/moonwitness-company-${companyId}`,
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': `sha256=${createHmac('sha256', process.env.WHATSAPP_WEBHOOK_SECRET!).update(raw).digest('hex')}`,
        },
        payload: raw,
      });
    };
    const privateMessage = {
      id: 'webhook-private-1',
      chat_id: '628111111111@s.whatsapp.net',
      from: '628111111111@s.whatsapp.net',
      sender_display_name: 'Webhook Contact',
      timestamp: '2026-10-24T10:00:00Z',
      is_from_me: false,
      body: 'Inbound from signed webhook',
    };
    expect((await postMessage(privateMessage)).statusCode).toBe(204);
    expect((await postMessage(privateMessage)).statusCode).toBe(204);
    const privateConversation = await db('whatsapp_conversations')
      .where({ company_id: companyId, jid: privateMessage.chat_id })
      .first();
    expect(privateConversation).toMatchObject({ name: 'Webhook Contact', unread_count: 1 });
    expect(
      await db('whatsapp_messages').where({ company_id: companyId, external_id: privateMessage.id })
    ).toMatchObject([
      {
        account_id: accountId,
        conversation_id: privateConversation.id,
        direction: 'inbound',
        status: 'received',
        content: privateMessage.body,
      },
    ]);
    const activeMembers = await db('company_memberships as membership')
      .join('users', 'users.id', 'membership.user_id')
      .where('membership.company_id', companyId)
      .where('users.active', true)
      .select('membership.user_id');
    const firstNotificationEvents = await db('outbox_events').where({
      company_id: companyId,
      event_type: 'notification.deliver',
    });
    expect(firstNotificationEvents).toHaveLength(activeMembers.length);
    for (const event of firstNotificationEvents) {
      const notificationPayload =
        typeof event.payload === 'string' ? JSON.parse(event.payload) : event.payload;
      expect(notificationPayload).toMatchObject({
        templateCode: 'whatsapp.inbound_message',
        resource: { model: 'whatsapp.conversation', id: privateConversation.id },
      });
    }

    expect(
      (
        await postMessage({
          id: 'webhook-view-once-private',
          chat_id: privateMessage.chat_id,
          from: privateMessage.from,
          timestamp: '2026-10-24T10:00:10Z',
          is_from_me: false,
          image: 'statics/media/private-view-once.jpg',
          view_once: true,
          body: 'Do not expose this caption',
        })
      ).statusCode
    ).toBe(204);
    expect(
      (
        await postMessage({
          id: 'webhook-future-type-private',
          chat_id: privateMessage.chat_id,
          from: privateMessage.from,
          timestamp: '2026-10-24T10:00:20Z',
          is_from_me: false,
          media_type: 'future_interactive_card',
        })
      ).statusCode
    ).toBe(204);
    const safeProviderMessages = await db('whatsapp_messages')
      .where({ company_id: companyId })
      .whereIn('external_id', ['webhook-view-once-private', 'webhook-future-type-private']);
    const viewOnceMessage = safeProviderMessages.find(
      (message) => message.external_id === 'webhook-view-once-private'
    );
    expect(viewOnceMessage).toMatchObject({
      message_type: 'text',
      provider_type: 'view_once',
      content: 'View-once media',
      media_file_name: null,
    });
    const futureTypeMessage = safeProviderMessages.find(
      (message) => message.external_id === 'webhook-future-type-private'
    );
    expect(futureTypeMessage).toMatchObject({
      message_type: 'text',
      provider_type: 'future_interactive_card',
    });
    const viewOnceRead = await app.inject({
      method: 'GET',
      url: `/whatsapp/media/${viewOnceMessage.id}`,
      headers: { authorization: 'Bearer test' },
    });
    expect(viewOnceRead.statusCode).toBe(404);

    const contactLid = '251556368777322@lid';
    expect(
      (
        await postMessage({
          id: 'webhook-private-lid-before-map',
          chat_id: contactLid,
          from: contactLid,
          timestamp: '2026-10-24T10:00:30Z',
          is_from_me: false,
          body: 'First seen as a LID',
        })
      ).statusCode
    ).toBe(204);
    const lidConversation = await db('whatsapp_conversations')
      .where({ company_id: companyId, jid: contactLid })
      .first();
    const contactAvatarKey = randomUUID();
    stored.set(contactAvatarKey, pngFixture());
    await db('whatsapp_conversations')
      .where({ company_id: companyId, id: lidConversation.id })
      .update({
        contact_picture_id: 'lid-avatar',
        contact_avatar_picture_id: 'lid-avatar',
        contact_avatar_key: contactAvatarKey,
      });
    const lidMessage = await db('whatsapp_messages')
      .where({ company_id: companyId, external_id: 'webhook-private-lid-before-map' })
      .first();
    await db('whatsapp_conversation_reads').insert({
      company_id: companyId,
      conversation_id: lidConversation.id,
      user_id: 1,
      last_read_message_id: lidMessage.id,
      last_read_at: lidMessage.create_date,
    });
    const canonicalPhoneJid = '628333444555@s.whatsapp.net';
    expect(
      (
        await postMessage({
          id: 'webhook-private-lid-after-map',
          chat_id: canonicalPhoneJid,
          from: canonicalPhoneJid,
          from_lid: contactLid,
          timestamp: '2026-10-24T10:00:45Z',
          is_from_me: false,
          body: 'Resolved to a phone JID',
        })
      ).statusCode
    ).toBe(204);
    const conversationsAfterLidResolution = await db('whatsapp_conversations')
      .where({ company_id: companyId })
      .whereIn('jid', [contactLid, canonicalPhoneJid]);
    expect(conversationsAfterLidResolution).toHaveLength(1);
    expect(conversationsAfterLidResolution[0]).toMatchObject({
      jid: canonicalPhoneJid,
      contact_picture_id: 'lid-avatar',
      contact_avatar_picture_id: 'lid-avatar',
      contact_avatar_key: contactAvatarKey,
    });
    const mergedMessages = await db('whatsapp_messages')
      .where({ company_id: companyId })
      .whereIn('external_id', ['webhook-private-lid-before-map', 'webhook-private-lid-after-map']);
    expect(new Set(mergedMessages.map((message) => message.conversation_id))).toEqual(
      new Set([conversationsAfterLidResolution[0].id])
    );
    expect(
      await db('whatsapp_conversation_aliases').where({
        company_id: companyId,
        alias_jid: contactLid,
        conversation_id: conversationsAfterLidResolution[0].id,
      })
    ).toHaveLength(1);
    expect(
      await db('whatsapp_conversation_reads').where({
        company_id: companyId,
        conversation_id: conversationsAfterLidResolution[0].id,
        user_id: 1,
        last_read_message_id: lidMessage.id,
      })
    ).toHaveLength(1);
    expect(
      (
        await postMessage({
          id: 'webhook-private-lid-after-known-map',
          chat_id: contactLid,
          from: contactLid,
          timestamp: '2026-10-24T10:00:48Z',
          is_from_me: false,
          body: 'Still grouped after the LID mapping is known',
        })
      ).statusCode
    ).toBe(204);
    const conversationsAfterKnownLid = await db('whatsapp_conversations')
      .where({ company_id: companyId })
      .whereIn('jid', [contactLid, canonicalPhoneJid]);
    expect(conversationsAfterKnownLid).toHaveLength(1);
    expect(conversationsAfterKnownLid[0].jid).toBe(canonicalPhoneJid);
    expect(
      await db('whatsapp_messages').where({
        company_id: companyId,
        external_id: 'webhook-private-lid-after-known-map',
        conversation_id: conversationsAfterLidResolution[0].id,
      })
    ).toHaveLength(1);
    const foreignDeviceId = 'moonwitness-company-foreign-lid-test';
    await db('whatsapp_accounts').insert({
      company_id: foreignCompanyId,
      gateway_device_id: foreignDeviceId,
      status: 'connected',
    });
    const foreignJid = '628444555666@s.whatsapp.net';
    const foreignPayload = {
      event: 'message',
      session_id: foreignDeviceId,
      payload: {
        id: 'webhook-foreign-lid-map',
        chat_id: foreignJid,
        from: foreignJid,
        from_lid: contactLid,
        timestamp: '2026-10-24T10:00:50Z',
        is_from_me: false,
        body: 'Same LID in another company',
      },
    };
    const foreignRaw = JSON.stringify(foreignPayload);
    const foreignResponse = await app.inject({
      method: 'POST',
      url: `/whatsapp/gowa/webhook/${foreignDeviceId}`,
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': `sha256=${createHmac('sha256', process.env.WHATSAPP_WEBHOOK_SECRET!)
          .update(foreignRaw)
          .digest('hex')}`,
      },
      payload: foreignRaw,
    });
    expect(foreignResponse.statusCode).toBe(204);
    const mainCompanyAlias = await db('whatsapp_conversation_aliases')
      .where({ company_id: companyId, alias_jid: contactLid })
      .first();
    const foreignCompanyAlias = await db('whatsapp_conversation_aliases')
      .where({ company_id: foreignCompanyId, alias_jid: contactLid })
      .first();
    expect(Number(mainCompanyAlias.conversation_id)).toBe(conversationsAfterLidResolution[0].id);
    expect(Number(foreignCompanyAlias.conversation_id)).not.toBe(
      conversationsAfterLidResolution[0].id
    );
    expect(
      await db('whatsapp_conversations').where({
        company_id: foreignCompanyId,
        jid: foreignJid,
      })
    ).toHaveLength(1);

    expect(
      (
        await postMessage({
          id: 'webhook-group-image-1',
          chat_id: '120363123456789@g.us',
          from: '628222222222@s.whatsapp.net',
          from_lid: '251556368777322@lid',
          sender_display_name: 'Group sender',
          timestamp: '2026-10-24T10:01:00Z',
          is_from_me: false,
          image: { path: 'statics/media/provider-image.jpg', caption: 'Group image caption' },
          filename: 'group-image.jpg',
        })
      ).statusCode
    ).toBe(204);
    const groupConversation = await db('whatsapp_conversations')
      .where({ company_id: companyId, jid: '120363123456789@g.us' })
      .first();
    const groupMessage = await db('whatsapp_messages')
      .where({ company_id: companyId, external_id: 'webhook-group-image-1' })
      .first();
    expect(Number(groupConversation.is_group)).toBe(1);
    expect(groupConversation.unread_count).toBe(1);
    await db('whatsapp_conversations')
      .where({ company_id: companyId, id: groupConversation.id })
      .update({
        group_participants_json: JSON.stringify([
          {
            jid: '628222222222@s.whatsapp.net',
            phone_number: '628222222222@s.whatsapp.net',
            display_name: 'Group admin',
            is_admin: true,
            is_super_admin: true,
          },
          {
            jid: '99112233@lid',
            phone_number: null,
            display_name: 'Group member',
            is_admin: false,
            is_super_admin: false,
          },
        ]),
        group_metadata_synced_at: new Date().toISOString(),
      });
    expect(groupMessage).toMatchObject({
      account_id: accountId,
      conversation_id: groupConversation.id,
      message_type: 'image',
      media_mime_type: 'image/jpeg',
      media_file_name: 'group-image.jpg',
      sender_jid: '628222222222@s.whatsapp.net',
      sender_display_name: 'Group sender',
      content: 'Group image caption',
      status: 'received',
    });
    expect(groupMessage.media_key).toBeNull();
    const groupHistory = await app.inject({
      method: 'GET',
      url: `/whatsapp/conversations/${groupConversation.id}/messages`,
      headers: { authorization: 'Bearer test' },
    });
    expect(groupHistory.statusCode).toBe(200);
    expect(groupHistory.json().data).toContainEqual(
      expect.objectContaining({
        id: groupMessage.id,
        content: 'Group image caption',
        sender_display_name: 'Group sender',
        sender_jid: '628222222222@s.whatsapp.net',
      })
    );
    expect(
      (
        await postMessage({
          id: 'webhook-group-lid-sender-1',
          chat_id: '120363123456789@g.us',
          from: '99112233@lid',
          from_lid: '99112233@lid',
          sender_display_name: 'LID group participant',
          timestamp: '2026-10-24T10:01:10Z',
          is_from_me: false,
          body: 'Message from a participant using LID identity',
        })
      ).statusCode
    ).toBe(204);
    const lidGroupMessage = await db('whatsapp_messages')
      .where({ company_id: companyId, external_id: 'webhook-group-lid-sender-1' })
      .first();
    expect(lidGroupMessage).toMatchObject({
      conversation_id: groupConversation.id,
      sender_jid: '99112233@lid',
      sender_display_name: 'LID group participant',
      content: 'Message from a participant using LID identity',
      status: 'received',
    });
    const adminAndMemberMessages = await Promise.all([
      postMessage({
        id: 'webhook-group-admin-message',
        chat_id: '120363123456789@g.us',
        from: '628222222222@s.whatsapp.net',
        sender_display_name: 'Group admin',
        timestamp: '2026-10-24T10:01:20Z',
        is_from_me: false,
        body: 'Message from group admin',
      }),
      postMessage({
        id: 'webhook-group-member-message',
        chat_id: '120363123456789@g.us',
        from: '99112233@lid',
        from_lid: '99112233@lid',
        sender_display_name: 'Group member',
        timestamp: '2026-10-24T10:01:21Z',
        is_from_me: false,
        body: 'Message from non-admin group member',
      }),
    ]);
    expect(adminAndMemberMessages.map((response) => response.statusCode)).toEqual([204, 204]);
    const storedRoleMessages = await db('whatsapp_messages')
      .where({ company_id: companyId })
      .whereIn('external_id', ['webhook-group-admin-message', 'webhook-group-member-message']);
    expect(storedRoleMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sender_jid: '628222222222@s.whatsapp.net',
          sender_display_name: 'Group admin',
          content: 'Message from group admin',
        }),
        expect.objectContaining({
          sender_jid: '99112233@lid',
          sender_display_name: 'Group member',
          content: 'Message from non-admin group member',
        }),
      ])
    );
    expect(
      await db('whatsapp_conversation_aliases').where({
        company_id: companyId,
        alias_jid: '251556368777322@lid',
      })
    ).toHaveLength(1);

    const notificationCountBeforeOutboundEcho = await db('outbox_events')
      .where({ company_id: companyId, event_type: 'notification.deliver' })
      .count({ count: '*' })
      .first();
    const sentAt = new Date().toISOString();
    const [pendingMessage] = await db('whatsapp_messages')
      .insert({
        company_id: companyId,
        account_id: accountId,
        conversation_id: privateConversation.id,
        external_id: `pending:${randomUUID()}`,
        direction: 'outbound',
        message_type: 'text',
        content: 'Echo before HTTP acknowledgement',
        status: 'sending',
        create_date: sentAt,
      })
      .returning(['id']);
    expect(
      (
        await postMessage({
          id: 'webhook-outbound-echo-1',
          chat_id: privateMessage.chat_id,
          from: '6281234567890@s.whatsapp.net',
          sender_display_name: 'My WhatsApp account',
          timestamp: sentAt,
          is_from_me: true,
          body: 'Echo before HTTP acknowledgement',
        })
      ).statusCode
    ).toBe(204);
    const reconciled = await db('whatsapp_messages')
      .where({ company_id: companyId, id: pendingMessage.id })
      .first();
    expect(reconciled).toMatchObject({ external_id: 'webhook-outbound-echo-1', status: 'sent' });
    expect(
      await db('whatsapp_messages').where({
        company_id: companyId,
        external_id: 'webhook-outbound-echo-1',
      })
    ).toHaveLength(1);
    expect(
      (await db('whatsapp_conversations').where({ id: privateConversation.id }).first()).name
    ).toBe('Webhook Contact');
    const notificationCountAfterOutboundEcho = await db('outbox_events')
      .where({ company_id: companyId, event_type: 'notification.deliver' })
      .count({ count: '*' })
      .first();
    expect(Number(notificationCountAfterOutboundEcho?.count)).toBe(
      Number(notificationCountBeforeOutboundEcho?.count)
    );
  });

  it('stores one durable send per idempotency key and rejects changed content', async () => {
    await connectAndMarkReady();
    providerChats = [{ jid: '628111111111@s.whatsapp.net', name: 'Private' }];
    const inbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    const conversationId = inbox.json().data[0].id as number;
    const key = randomUUID();
    const headers = { authorization: 'Bearer test', 'idempotency-key': key };
    const payload = { content: 'Exactly once from Board' };
    const first = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers,
      payload,
    });
    await db('whatsapp_accounts')
      .where({ company_id: companyId })
      .update({ status: 'disconnected' });
    const duplicate = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers,
      payload,
    });
    expect(first.statusCode).toBe(202);
    expect(duplicate.statusCode).toBe(202);
    expect(duplicate.json().data.id).toBe(first.json().data.id);
    const queued = await db('outbox_events')
      .where({ event_type: 'whatsapp.message.send' })
      .count('* as count')
      .first();
    expect(Number(queued?.count)).toBe(1);
    const changed = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers,
      payload: { content: 'Different message' },
    });
    expect(changed.statusCode).toBe(409);
    const messageId = first.json().data.id as number;
    await db('whatsapp_messages')
      .where({ id: messageId })
      .update({ status: 'failed', retryable: true });
    const retry = await app.inject({
      method: 'POST',
      url: `/whatsapp/messages/${messageId}/retry`,
      headers: { authorization: 'Bearer test' },
    });
    expect(retry.statusCode).toBe(202);
    expect(retry.json().data.status).toBe('queued');
    const messageAudits = await db('audit_logs').where({ model: 'whatsapp.message' }).orderBy('id');
    expect(messageAudits.map((entry) => entry.operation)).toEqual(['send_queued', 'retry_queued']);
    expect(messageAudits.every((entry) => !entry.changes.includes('Exactly once'))).toBe(true);
    const retryEvents = await db('outbox_events')
      .where({ event_type: 'whatsapp.message.send' })
      .count('* as count')
      .first();
    expect(Number(retryEvents?.count)).toBe(2);
    await db('whatsapp_messages').where({ id: messageId }).update({ status: 'unknown' });
    const ambiguousRetry = await app.inject({
      method: 'POST',
      url: `/whatsapp/messages/${messageId}/retry`,
      headers: { authorization: 'Bearer test' },
    });
    expect(ambiguousRetry.statusCode).toBe(409);
  });

  it('expires queued messages after 24 hours without sending them to GoWA', async () => {
    await connectAndMarkReady();
    providerChats = [{ jid: '628111111111@s.whatsapp.net', name: 'Private' }];
    const inbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    const conversationId = inbox.json().data[0].id as number;
    const response = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: { authorization: 'Bearer test', 'idempotency-key': randomUUID() },
      payload: { content: 'expire this queued message' },
    });
    const messageId = response.json().data.id as number;
    const event = await db('outbox_events')
      .where({ aggregate_id: messageId, event_type: 'whatsapp.message.send' })
      .first();
    await db('whatsapp_messages')
      .where({ id: messageId })
      .update({ create_date: new Date(Date.now() - 25 * 60 * 60 * 1_000).toISOString() });

    await dispatchQueuedWhatsAppMessage(messageId, companyId, event.id, storage);
    expect(providerTextSendCount).toBe(0);
    const expiredMessage = await db('whatsapp_messages').where({ id: messageId }).first();
    expect(expiredMessage).toMatchObject({
      status: 'failed',
      last_error: 'WhatsApp delivery expired after 24 hours in the queue.',
    });
    expect(Boolean(expiredMessage.retryable)).toBe(false);
  });

  it('repairs the conversation preview after GoWA confirms without sending the message twice', async () => {
    await connectAndMarkReady();
    providerChats = [{ jid: '628111111111@s.whatsapp.net', name: 'Preview recovery' }];
    const inbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    const conversation = inbox.json().data[0] as { id: number; last_message: string | null };
    const response = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversation.id}/messages`,
      headers: { authorization: 'Bearer test', 'idempotency-key': randomUUID() },
      payload: { content: 'Accepted once' },
    });
    const messageId = response.json().data.id as number;
    const event = await db('outbox_events')
      .where({ aggregate_id: messageId, event_type: 'whatsapp.message.send' })
      .first();
    const sendsBefore = providerTextSendCount;
    await createFailingUpdateTrigger(
      'fail_whatsapp_preview',
      'whatsapp_conversations',
      'last_message',
      'simulated preview cache failure'
    );

    await expect(
      dispatchQueuedWhatsAppMessage(messageId, companyId, event.id, storage)
    ).rejects.toThrow('simulated preview cache failure');
    expect((await db('whatsapp_messages').where({ id: messageId }).first()).status).toBe('sent');
    expect(providerTextSendCount).toBe(sendsBefore + 1);

    await dropFailingUpdateTrigger('fail_whatsapp_preview', 'whatsapp_conversations');
    await dispatchQueuedWhatsAppMessage(messageId, companyId, event.id, storage);
    const repaired = await db('whatsapp_conversations').where({ id: conversation.id }).first();
    expect(repaired.last_message).toBe('Accepted once');
    expect(providerTextSendCount).toBe(sendsBefore + 1);

    const olderDeliveryAt = new Date(Date.now() - 60_000).toISOString();
    const newerDeliveryAt = new Date().toISOString();
    await db('whatsapp_messages').where({ id: messageId }).update({ write_date: olderDeliveryAt });
    await db('whatsapp_conversations').where({ id: conversation.id }).update({
      last_message: 'A newer provider message',
      last_message_at: newerDeliveryAt,
    });
    await dispatchQueuedWhatsAppMessage(messageId, companyId, event.id, storage);
    const afterOldEventReplay = await db('whatsapp_conversations')
      .where({ id: conversation.id })
      .first();
    expect(afterOldEventReplay.last_message).toBe('A newer provider message');
    expect(providerTextSendCount).toBe(sendsBefore + 1);
  });

  it('persists the GoWA acknowledgement in the outbox before updating the message row', async () => {
    await connectAndMarkReady();
    providerChats = [{ jid: '628111111111@s.whatsapp.net', name: 'Ack recovery' }];
    const inbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    const conversationId = inbox.json().data[0].id as number;
    const response = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: { authorization: 'Bearer test', 'idempotency-key': randomUUID() },
      payload: { content: 'Persist provider acknowledgement' },
    });
    const messageId = response.json().data.id as number;
    const event = await db('outbox_events')
      .where({ aggregate_id: messageId, event_type: 'whatsapp.message.send' })
      .first();
    const sendsBefore = providerTextSendCount;
    await createFailingUpdateTrigger(
      'fail_whatsapp_message_ack',
      'whatsapp_messages',
      'status',
      'simulated message row failure',
      "NEW.status = 'sent'"
    );

    await expect(
      dispatchQueuedWhatsAppMessage(messageId, companyId, event.id, storage)
    ).rejects.toThrow('simulated message row failure');
    const eventAfterAck = await db('outbox_events').where({ id: event.id }).first();
    const persistedPayload = JSON.parse(eventAfterAck.payload) as {
      provider_ack?: { external_id: string };
    };
    expect(persistedPayload.provider_ack?.external_id).toBeTruthy();
    expect((await db('whatsapp_messages').where({ id: messageId }).first()).status).toBe('sending');

    await dropFailingUpdateTrigger('fail_whatsapp_message_ack', 'whatsapp_messages');
    await dispatchQueuedWhatsAppMessage(
      messageId,
      companyId,
      event.id,
      storage,
      persistedPayload.provider_ack
    );
    expect((await db('whatsapp_messages').where({ id: messageId }).first()).status).toBe('sent');
    expect(
      (await db('whatsapp_conversations').where({ id: conversationId }).first()).last_message
    ).toBe('Persist provider acknowledgement');
    expect(providerTextSendCount).toBe(sendsBefore + 1);
  });

  it('reconciles one unambiguous timed-out outbound message from GoWA history', async () => {
    await connectAndMarkReady();
    providerChats = [{ jid: '628111111111@s.whatsapp.net', name: 'Reconcile outbound' }];
    const inbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    const conversationId = inbox.json().data[0].id as number;
    const response = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: { authorization: 'Bearer test', 'idempotency-key': randomUUID() },
      payload: { content: 'Delivery response was lost' },
    });
    const messageId = response.json().data.id as number;
    const sentAt = new Date(Date.now() - 5_000).toISOString();
    await db('whatsapp_messages')
      .where({ id: messageId, company_id: companyId })
      .update({ status: 'unknown', create_date: sentAt });
    providerMessages = [
      {
        id: 'gowa-reconciled-message',
        chat_jid: '628111111111@s.whatsapp.net',
        content: 'Delivery response was lost',
        timestamp: new Date(Date.parse(sentAt) + 2_000).toISOString(),
        is_from_me: true,
        media_type: 'text',
      },
    ];
    const accountId = Number(
      (await db('whatsapp_accounts').where({ company_id: companyId }).first()).id
    );
    await db('whatsapp_messages').insert({
      company_id: companyId,
      account_id: accountId,
      conversation_id: conversationId,
      external_id: 'gowa-reconciled-message',
      direction: 'outbound',
      message_type: 'text',
      content: 'Delivery response was lost',
      status: 'sent',
      attempt_count: 1,
      retryable: false,
      create_date: new Date(Date.parse(sentAt) + 2_000).toISOString(),
    });

    const refreshed = await app.inject({
      method: 'GET',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: { authorization: 'Bearer test' },
    });
    const reconciled = await db('whatsapp_messages').where({ id: messageId }).first();
    expect(reconciled).toMatchObject({
      external_id: 'gowa-reconciled-message',
      status: 'sent',
    });
    expect(Boolean(reconciled.retryable)).toBe(false);
    expect(
      refreshed
        .json()
        .data.filter((item: { content: string }) => item.content === 'Delivery response was lost')
    ).toHaveLength(1);
    const reconciledCount = await db('whatsapp_messages')
      .where({ company_id: companyId, external_id: 'gowa-reconciled-message' })
      .count('* as count')
      .first();
    expect(Number(reconciledCount.count)).toBe(1);
  });

  it('recovers when GoWA accepts a send but the HTTP response is lost', async () => {
    await connectAndMarkReady();
    providerChats = [{ jid: '628111111111@s.whatsapp.net', name: 'Lost response' }];
    const inbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    const conversationId = inbox.json().data[0].id as number;
    const response = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: { authorization: 'Bearer test', 'idempotency-key': randomUUID() },
      payload: { content: 'Accepted despite response loss' },
    });
    const messageId = response.json().data.id as number;
    const event = await db('outbox_events')
      .where({ aggregate_id: messageId, event_type: 'whatsapp.message.send' })
      .first();
    acceptThenTimeout = true;

    await dispatchQueuedWhatsAppMessage(messageId, companyId, event.id, storage);
    expect((await db('whatsapp_messages').where({ id: messageId }).first()).status).toBe('unknown');
    expect(providerTextSendCount).toBe(1);

    const refreshed = await app.inject({
      method: 'GET',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: { authorization: 'Bearer test' },
    });
    const reconciled = await db('whatsapp_messages').where({ id: messageId }).first();
    expect(reconciled).toMatchObject({
      external_id: 'accepted-before-response-timeout',
      status: 'sent',
    });
    expect(Boolean(reconciled.retryable)).toBe(false);
    expect(
      refreshed
        .json()
        .data.filter(
          (item: { content: string }) => item.content === 'Accepted despite response loss'
        )
    ).toHaveLength(1);
    expect(providerTextSendCount).toBe(1);
  });

  it('does not reconcile timed-out sends when more than one outbound message matches', async () => {
    await connectAndMarkReady();
    providerChats = [{ jid: '628111111111@s.whatsapp.net', name: 'Ambiguous reconcile' }];
    const inbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    const conversationId = inbox.json().data[0].id as number;
    const first = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: { authorization: 'Bearer test', 'idempotency-key': randomUUID() },
      payload: { content: 'Same outbound body' },
    });
    const second = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: { authorization: 'Bearer test', 'idempotency-key': randomUUID() },
      payload: { content: 'Same outbound body' },
    });
    const at = new Date(Date.now() - 5_000).toISOString();
    await db('whatsapp_messages')
      .whereIn('id', [first.json().data.id, second.json().data.id])
      .update({ status: 'unknown', create_date: at });
    providerMessages = [
      {
        id: 'gowa-ambiguous-message',
        chat_jid: '628111111111@s.whatsapp.net',
        content: 'Same outbound body',
        timestamp: at,
        is_from_me: true,
        media_type: 'text',
      },
    ];

    await app.inject({
      method: 'GET',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: { authorization: 'Bearer test' },
    });
    const pending = await db('whatsapp_messages')
      .where({ company_id: companyId, direction: 'outbound', content: 'Same outbound body' })
      .orderBy('id');
    expect(pending).toHaveLength(3);
    expect(pending.slice(0, 2).every((message) => message.status === 'unknown')).toBe(true);
    expect(pending.slice(0, 2).every((message) => message.external_id.startsWith('pending:'))).toBe(
      true
    );
  });

  it('stops automatic and manual retries after five delivery attempts', async () => {
    await connectAndMarkReady();
    providerChats = [{ jid: '628111111111@s.whatsapp.net', name: 'Private' }];
    const inbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    const conversationId = inbox.json().data[0].id as number;
    const response = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: { authorization: 'Bearer test', 'idempotency-key': randomUUID() },
      payload: { content: 'limited retry message' },
    });
    const messageId = response.json().data.id as number;
    const event = await db('outbox_events')
      .where({ aggregate_id: messageId, event_type: 'whatsapp.message.send' })
      .first();
    await db('whatsapp_accounts')
      .where({ company_id: companyId })
      .update({ status: 'disconnected' });
    await db('whatsapp_messages').where({ id: messageId }).update({ attempt_count: 4 });

    await dispatchQueuedWhatsAppMessage(messageId, companyId, event.id, storage);
    const exhausted = await db('whatsapp_messages').where({ id: messageId }).first();
    expect(exhausted.status).toBe('failed');
    expect(Boolean(exhausted.retryable)).toBe(false);
    const retry = await app.inject({
      method: 'POST',
      url: `/whatsapp/messages/${messageId}/retry`,
      headers: { authorization: 'Bearer test' },
    });
    expect(retry.statusCode).toBe(409);
  });

  it.skipIf(process.env.ATTACHMENT_S3_ACCEPTANCE !== '1')(
    'stores outbound WhatsApp media in live S3 storage and serves it back through the API',
    async () => {
      const s3Storage = new S3AttachmentStorage({
        endpoint: process.env.ATTACHMENT_S3_ENDPOINT ?? 'http://127.0.0.1:9000',
        region: process.env.ATTACHMENT_S3_REGION ?? 'us-east-1',
        bucket: process.env.ATTACHMENT_S3_BUCKET ?? 'moonwitness-attachments',
        accessKeyId: process.env.ATTACHMENT_S3_ACCESS_KEY ?? '',
        secretAccessKey: process.env.ATTACHMENT_S3_SECRET_KEY ?? '',
        forcePathStyle: process.env.ATTACHMENT_S3_FORCE_PATH_STYLE !== 'false',
      });
      activeStorage = s3Storage;
      let mediaKey: string | undefined;
      try {
        await s3Storage.checkReady();
        await connectAndMarkReady();
        providerChats = [
          {
            jid: '628111111111@s.whatsapp.net',
            name: 'S3 acceptance',
            last_message_time: '2026-10-24T00:00:00Z',
          },
        ];
        const inbox = await app.inject({
          method: 'GET',
          url: '/whatsapp/conversations',
          headers: { authorization: 'Bearer test' },
        });
        expect(inbox.statusCode).toBe(200);
        const conversationId = inbox.json().data[0].id as number;
        const content = Buffer.from(`S3 WhatsApp acceptance ${randomUUID()}`);
        const upload = multipartPayload(
          { content: 'S3 acceptance' },
          { name: 's3-acceptance.bin', mime: 'application/octet-stream', bytes: content }
        );
        const sent = await app.inject({
          method: 'POST',
          url: `/whatsapp/conversations/${conversationId}/messages`,
          headers: {
            authorization: 'Bearer test',
            'idempotency-key': randomUUID(),
            'content-type': upload.contentType,
          },
          payload: upload.payload,
        });
        expect(sent.statusCode, sent.payload).toBe(202);
        const messageId = sent.json().data.id as number;
        mediaKey = (await db('whatsapp_messages').where({ id: messageId }).first('media_key'))
          ?.media_key as string | undefined;
        expect(mediaKey).toBeDefined();

        const media = await app.inject({
          method: 'GET',
          url: `/whatsapp/media/${messageId}`,
          headers: { authorization: 'Bearer test' },
        });
        expect(media.statusCode).toBe(200);
        expect(media.body).toBe(content.toString());
      } finally {
        if (mediaKey) await s3Storage.delete(mediaKey).catch(() => undefined);
        activeStorage = memoryStorage;
        await closeS3AttachmentStorage(s3Storage);
      }
    },
    30_000
  );

  it('does not send media to WhatsApp when the attachment cannot be stored first', async () => {
    const accountId = await connectAndMarkReady();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111111111@s.whatsapp.net',
        name: 'Private',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    failAttachmentPut = true;
    const upload = multipartPayload(
      { content: 'Photo' },
      { name: 'test.png', mime: 'image/png', bytes: pngFixture() }
    );
    const response = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversation.id}/messages`,
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': randomUUID(),
        'content-type': upload.contentType,
      },
      payload: upload.payload,
    });
    expect(response.statusCode, response.payload).toBe(503);
    expect(providerImageSendCount).toBe(0);
    const count = await db('whatsapp_messages').count({ count: '*' }).first();
    expect(Number(count?.count)).toBe(0);
  });

  it('issues conversation-scoped direct upload tickets and scans S3 objects before queueing', async () => {
    const accountId = await connectAndMarkReady();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111111111@s.whatsapp.net',
        name: 'Direct upload test',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const headers = { authorization: 'Bearer test' };
    const ticketResponse = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversation.id}/uploads`,
      headers,
      payload: {
        file_name: 'direct.png',
        content_type: 'image/png',
        size_bytes: pngFixture().length,
      },
    });
    expect(ticketResponse.statusCode).toBe(201);
    const ticket = ticketResponse.json().data as {
      upload_id: number;
      url: string;
      method: string;
      fields: Record<string, string>;
      size_bytes: number;
    };
    expect(ticket).toMatchObject({ method: 'POST', size_bytes: pngFixture().length });
    expect(ticket.url).toBe('https://storage.test/private-attachments');

    const uploadedKey = ticket.fields.key!;
    stored.set(uploadedKey, pngFixture());
    const sent = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversation.id}/messages`,
      headers: { ...headers, 'idempotency-key': `direct-upload-${randomUUID()}` },
      payload: { content: 'captured directly', upload_ticket_id: ticket.upload_id },
    });
    expect(sent.statusCode).toBe(202);
    expect(sent.json().data).toMatchObject({
      message_type: 'image',
      media_scan_status: 'clean',
      media_size_bytes: pngFixture().length,
    });
    const storedMessage = await db('whatsapp_messages')
      .where({ id: sent.json().data.id })
      .first('media_key');
    expect(storedMessage.media_key).not.toBe(uploadedKey);
    expect(stored.get(storedMessage.media_key)).toEqual(pngFixture());
    const reused = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversation.id}/messages`,
      headers: { ...headers, 'idempotency-key': `direct-reuse-${randomUUID()}` },
      payload: { content: 'second message', upload_ticket_id: ticket.upload_id },
    });
    expect(reused.statusCode).toBe(409);
    stored.set(uploadedKey, Buffer.from('overwritten after signed URL replay'));
    expect(stored.get(storedMessage.media_key)).toEqual(pngFixture());
    expect(
      await db('whatsapp_upload_tickets')
        .where({ id: ticket.upload_id, company_id: companyId })
        .first('consumed_message_id')
    ).toMatchObject({ consumed_message_id: sent.json().data.id });
    expect(providerImageSendCount).toBe(0);
  });

  it('prevents direct upload tickets from crossing companies, users, conversations, or expiry', async () => {
    const accountId = await connectAndMarkReady();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111111111@s.whatsapp.net',
        name: 'Direct upload scope test',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const ticketResponse = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversation.id}/uploads`,
      headers: { authorization: 'Bearer test' },
      payload: {
        file_name: 'direct.png',
        content_type: 'image/png',
        size_bytes: pngFixture().length,
      },
    });
    const ticket = ticketResponse.json().data as {
      upload_id: number;
      fields: Record<string, string>;
    };
    stored.set(ticket.fields.key!, pngFixture());
    const base = {
      method: 'POST' as const,
      url: `/whatsapp/conversations/${conversation.id}/messages`,
      payload: { content: 'caption', upload_ticket_id: ticket.upload_id },
    };
    expect(
      (
        await app.inject({
          ...base,
          headers: {
            authorization: 'Bearer test',
            'x-test-company': 'foreign',
            'idempotency-key': `direct-tenant-${randomUUID()}`,
          },
        })
      ).statusCode
    ).toBe(404);
    expect(
      (
        await app.inject({
          ...base,
          headers: {
            authorization: 'Bearer test',
            'x-test-user-id': '2',
            'idempotency-key': `direct-user-${randomUUID()}`,
          },
        })
      ).statusCode
    ).toBe(404);
    await db('whatsapp_upload_tickets')
      .where({ id: ticket.upload_id })
      .update({ expires_at: new Date(Date.now() - 1000).toISOString() });
    const expired = await app.inject({
      ...base,
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': `direct-expired-${randomUUID()}`,
      },
    });
    expect(expired.statusCode).toBe(410);
    expect(stored.has(ticket.fields.key!)).toBe(false);
  });

  it('rejects direct uploads with mismatched signatures or infected contents', async () => {
    const accountId = await connectAndMarkReady();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111111111@s.whatsapp.net',
        name: 'Direct upload scan test',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const headers = { authorization: 'Bearer test' };
    const createTicket = (contentType: string) =>
      app.inject({
        method: 'POST',
        url: `/whatsapp/conversations/${conversation.id}/uploads`,
        headers,
        payload: {
          file_name: 'direct.png',
          content_type: contentType,
          size_bytes: pngFixture().length,
        },
      });
    const mismatch = (await createTicket('image/jpeg')).json().data as {
      upload_id: number;
      fields: Record<string, string>;
    };
    stored.set(mismatch.fields.key!, pngFixture());
    const mismatched = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversation.id}/messages`,
      headers: { ...headers, 'idempotency-key': `direct-mime-${randomUUID()}` },
      payload: { content: '', upload_ticket_id: mismatch.upload_id },
    });
    expect(mismatched.statusCode).toBe(422);
    expect(stored.has(mismatch.fields.key!)).toBe(false);

    const infected = (await createTicket('image/png')).json().data as {
      upload_id: number;
      fields: Record<string, string>;
    };
    stored.set(infected.fields.key!, pngFixture());
    scanAsInfected = true;
    const infectedResponse = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversation.id}/messages`,
      headers: { ...headers, 'idempotency-key': `direct-infected-${randomUUID()}` },
      payload: { content: '', upload_ticket_id: infected.upload_id },
    });
    expect(infectedResponse.statusCode).toBe(422);
    expect(infectedResponse.json().error).toContain('malware');
    expect(stored.has(infected.fields.key!)).toBe(false);
    expect(await db('whatsapp_messages').where({ conversation_id: conversation.id })).toHaveLength(
      0
    );
  });

  it('rejects uploaded content when its bytes do not match the declared MIME type', async () => {
    const accountId = await connectAndMarkReady();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111111111@s.whatsapp.net',
        name: 'Private',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const upload = multipartPayload(
      { content: 'Wrong type' },
      { name: 'wrong.jpg', mime: 'image/jpeg', bytes: pngFixture() }
    );
    const response = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversation.id}/messages`,
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': randomUUID(),
        'content-type': upload.contentType,
      },
      payload: upload.payload,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain('does not match');
    expect(providerImageSendCount).toBe(0);
    const messageCount = await db('whatsapp_messages').count({ count: '*' }).first();
    expect(Number(messageCount?.count)).toBe(0);
  });

  it('rejects empty files and legacy Base64 payloads before creating a message', async () => {
    const accountId = await connectAndMarkReady();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111111111@s.whatsapp.net',
        name: 'Private',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const emptyUpload = multipartPayload(
      { content: 'Invalid file' },
      { name: 'empty.bin', mime: 'application/octet-stream', bytes: Buffer.alloc(0) }
    );
    const emptyResponse = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversation.id}/messages`,
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': randomUUID(),
        'content-type': emptyUpload.contentType,
      },
      payload: emptyUpload.payload,
    });
    expect(emptyResponse.statusCode).toBe(400);
    const legacy = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversation.id}/messages`,
      headers: { authorization: 'Bearer test', 'idempotency-key': randomUUID() },
      payload: { content: 'Legacy', media_base64: 'aGVsbG8=' },
    });
    expect(legacy.statusCode).toBe(400);
    const messageCount = await db('whatsapp_messages').count({ count: '*' }).first();
    expect(Number(messageCount?.count)).toBe(0);
  });

  it('sanitizes traversal and control characters from uploaded filenames', async () => {
    const accountId = await connectAndMarkReady();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111111111@s.whatsapp.net',
        name: 'Private',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const upload = multipartPayload(
      { content: 'Filename check' },
      { name: '../../folder\r\nbad.png', mime: 'image/png', bytes: pngFixture() }
    );
    const response = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversation.id}/messages`,
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': randomUUID(),
        'content-type': upload.contentType,
      },
      payload: upload.payload,
    });
    expect(response.statusCode).toBe(202);
    expect(response.json().data.media_file_name).toBe('folder');
  });

  it('serves provider media with an inline-safe MIME derived from its bytes', async () => {
    await connectAndMarkReady();
    providerChats = [{ jid: '628111111111@s.whatsapp.net', name: 'Private' }];
    const inbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    const conversationId = inbox.json().data[0].id as number;
    providerMessages = [
      {
        id: 'incoming-image',
        chat_jid: '628111111111@s.whatsapp.net',
        content: '',
        timestamp: '2026-10-23T11:00:00Z',
        is_from_me: false,
        media_type: 'image',
        mime_type: 'image/png',
      },
    ];
    const messages = await app.inject({
      method: 'GET',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: { authorization: 'Bearer test' },
    });
    const messageId = messages.json().data[0].id as number;
    providerDownloadBytes = Buffer.from('<script>alert(1)</script>');
    providerDownloadFileName = '../../evil\r\nX.html';
    const response = await app.inject({
      method: 'GET',
      url: `/whatsapp/media/${messageId}`,
      headers: { authorization: 'Bearer test' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('application/octet-stream');
    expect(response.headers['content-disposition']).toMatch(/^attachment;/u);
    expect(response.headers['content-disposition']).toContain('filename=".._.._evil__X.html"');
    expect(response.headers['content-security-policy']).toContain("default-src 'none'; sandbox");
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect((await db('whatsapp_messages').where({ id: messageId }).first()).media_mime_type).toBe(
      'application/octet-stream'
    );
    expect(streamPutCount).toBe(1);
    expect(streamGetCount).toBe(2);
    expect(bufferGetCount).toBe(0);
    const cachedResponse = await app.inject({
      method: 'GET',
      url: `/whatsapp/media/${messageId}`,
      headers: { authorization: 'Bearer test' },
    });
    expect(cachedResponse.body).toBe(providerDownloadBytes.toString());
    expect(streamGetCount).toBe(3);
    expect(bufferGetCount).toBe(0);
  });

  it('does not cache provider downloads shorter than their declared content length', async () => {
    await connectAndMarkReady();
    providerChats = [{ jid: '628111111111@s.whatsapp.net', name: 'Private' }];
    const inbox = await app.inject({
      method: 'GET',
      url: '/whatsapp/conversations',
      headers: { authorization: 'Bearer test' },
    });
    const conversationId = inbox.json().data[0].id as number;
    providerMessages = [
      {
        id: 'incoming-image',
        chat_jid: '628111111111@s.whatsapp.net',
        content: '',
        timestamp: '2026-10-23T11:00:00Z',
        is_from_me: false,
        media_type: 'image',
      },
    ];
    const messages = await app.inject({
      method: 'GET',
      url: `/whatsapp/conversations/${conversationId}/messages`,
      headers: { authorization: 'Bearer test' },
    });
    const messageId = messages.json().data[0].id as number;
    providerDownloadDeclaredLength = pngFixture().length + 8;
    const response = await app.inject({
      method: 'GET',
      url: `/whatsapp/media/${messageId}`,
      headers: { authorization: 'Bearer test' },
    });
    expect(response.statusCode).toBe(502);
    expect(response.json().error).toContain('incomplete media');
    expect((await db('whatsapp_messages').where({ id: messageId }).first()).media_key).toBeNull();
    expect(stored.size).toBe(0);
  });

  it('enforces the shared 10 MiB raw-file limit during multipart upload', async () => {
    const accountId = await connectAndMarkReady();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111111111@s.whatsapp.net',
        name: 'Private',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const upload = multipartPayload(
      { content: 'Oversized file' },
      { name: 'too-large.png', mime: 'image/png', bytes: pngFixture(MAX_ATTACHMENT_BYTES + 1) }
    );
    const response = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversation.id}/messages`,
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': randomUUID(),
        'content-type': upload.contentType,
      },
      payload: upload.payload,
    });
    expect(response.statusCode, response.payload).toBe(413);
    expect(providerImageSendCount).toBe(0);
  });

  it('accepts exactly 10 MiB through multipart streaming', async () => {
    const accountId = await connectAndMarkReady();
    const [conversation] = await db('whatsapp_conversations')
      .insert({
        company_id: companyId,
        account_id: accountId,
        jid: '628111111111@s.whatsapp.net',
        name: 'Private',
        is_group: false,
        unread_count: 0,
      })
      .returning(['id']);
    const upload = multipartPayload(
      { content: 'Maximum size file' },
      { name: 'maximum.png', mime: 'image/png', bytes: pngFixture(MAX_ATTACHMENT_BYTES) }
    );
    const response = await app.inject({
      method: 'POST',
      url: `/whatsapp/conversations/${conversation.id}/messages`,
      headers: {
        authorization: 'Bearer test',
        'idempotency-key': randomUUID(),
        'content-type': upload.contentType,
      },
      payload: upload.payload,
    });
    expect(response.statusCode).toBe(202);
    expect(providerImageSendCount).toBe(0);
    const storedContent = [...stored.values()][0];
    expect(storedContent?.byteLength).toBe(MAX_ATTACHMENT_BYTES);
  });
});
