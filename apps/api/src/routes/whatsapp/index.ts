/**
 * WhatsApp HTTP surface.
 *
 * This file is the single entry point: it owns plugin setup, resolves optional collaborators once,
 * and replays every route handler in the order they were originally registered. Fastify matches
 * routes in registration order, so the ordering here is behaviour, not style — the route table
 * snapshot in apps/api/tests/whatsapp-routes.snapshot.test.ts fails if it changes.
 *
 * Handlers live in the sibling modules by domain. They were moved out of the original single-file
 * router verbatim; shared logic they depend on is in ./helpers.ts, ./shared.ts and ./state.ts.
 */
import type { FastifyPluginAsync } from 'fastify';
import multipart from '@fastify/multipart';
import { MAX_ATTACHMENT_BYTES } from '@moonwitness/types';
import { createAttachmentScanner } from '../../whatsapp/clamav-scanner.js';
import { createVideoPoster } from '../../whatsapp/media-thumbnail.js';
import type { WhatsappRouteContext, WhatsappRoutesOptions } from './types.js';
import { route0, route1, route2, route3, route4, route5, route7 } from './account.js';
import {
  route8,
  route9,
  route12,
  route13,
  route17,
  route18,
  route20,
  route21,
  route22,
  route36,
  route37,
} from './conversation.js';
import {
  route14,
  route15,
  route19,
  route23,
  route24,
  route25,
  route26,
  route27,
  route28,
  route31,
} from './group.js';
import { route16, route29, route30 } from './contact.js';
import {
  route6,
  route10,
  route11,
  route32,
  route33,
  route34,
  route35,
  route38,
  route39,
  route40,
} from './message.js';
import { route41, route42 } from './media.js';

export const whatsappRoutes: FastifyPluginAsync<WhatsappRoutesOptions> = async (app, options) => {
  const ctx: WhatsappRouteContext = {
    options,
    attachmentScanner:
      options.attachmentScanner === undefined
        ? createAttachmentScanner()
        : options.attachmentScanner,
    createVideoPoster: options.createVideoPoster ?? createVideoPoster,
  };
  await app.register(multipart, {
    limits: { fileSize: MAX_ATTACHMENT_BYTES, files: 1, fields: 5, fieldSize: 16 * 1024 },
  });

  // Registration order is load-bearing: Fastify resolves overlapping paths (for example
  // /whatsapp/media/:id/thumbnail before /whatsapp/media/:id) by first match. This sequence is the
  // exact order of the original single-file router and is pinned by the route snapshot test.
  route0(app, ctx);
  route1(app, ctx);
  route2(app, ctx);
  route3(app, ctx);
  route4(app, ctx);
  route5(app, ctx);
  route6(app, ctx);
  route7(app, ctx);
  route8(app, ctx);
  route9(app, ctx);
  route10(app, ctx);
  route11(app, ctx);
  route12(app, ctx);
  route13(app, ctx);
  route14(app, ctx);
  route15(app, ctx);
  route16(app, ctx);
  route17(app, ctx);
  route18(app, ctx);
  route19(app, ctx);
  route20(app, ctx);
  route21(app, ctx);
  route22(app, ctx);
  route23(app, ctx);
  route24(app, ctx);
  route25(app, ctx);
  route26(app, ctx);
  route27(app, ctx);
  route28(app, ctx);
  route29(app, ctx);
  route30(app, ctx);
  route31(app, ctx);
  route32(app, ctx);
  route33(app, ctx);
  route34(app, ctx);
  route35(app, ctx);
  route36(app, ctx);
  route37(app, ctx);
  route38(app, ctx);
  route39(app, ctx);
  route40(app, ctx);
  route41(app, ctx);
  route42(app, ctx);
};
