import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { noStore } from '../http/headers.js';
import { readPaasConfig, type PaasEnvConfig } from '../paas/config.js';
import {
  applyWebhookUpdates,
  extractWorkloadUpdates,
  resolveWebhookSecret,
  verifyWebhookRequest,
  PaasWebhookError,
  summarizeWebhookError,
  WEBHOOK_FRESHNESS_MS,
} from '../paas/webhooks.js';
import type { StoredConnectorRow } from '../paas/service.js';
import { recordPaasActionLog } from '../paas/service.js';

export interface PaasWebhookRoutesOptions {
  readonly config?: PaasEnvConfig;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

/** Connector codes are stable lowercase identifiers; reject anything else before a DB read. */
const CONNECTOR_CODE_PATTERN = /^[a-z][a-z0-9_-]{1,39}$/u;

/** Upper bound on accepted webhook bytes, so a hostile sender cannot exhaust memory. */
const MAX_WEBHOOK_BYTES = 262_144;

export const paasWebhookRoutes: FastifyPluginAsync<PaasWebhookRoutesOptions> = async (
  fastify,
  options
) => {
  const env = options.environment ?? process.env;
  const config: PaasEnvConfig = options.config ?? readPaasConfig(env);

  // The signature is computed over the exact received bytes, so this route needs the raw
  // Buffer rather than a parsed object. `parseAs: 'buffer'` is scoped to this encapsulated
  // plugin and therefore cannot affect JSON parsing anywhere else in the app.
  fastify.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer', bodyLimit: MAX_WEBHOOK_BYTES },
    (_request, body, done) => {
      done(null, body);
    }
  );

  fastify.post<{ Params: { code: string } }>(
    '/api/paas/webhooks/:code',
    async (request, reply: FastifyReply) => {
      noStore(reply);

      const code = request.params.code;
      if (!CONNECTOR_CODE_PATTERN.test(code)) {
        return reply.code(400).send({ success: false, error: 'Invalid connector code' });
      }

      const rawBody = request.body;
      if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
        return reply
          .code(400)
          .send({ success: false, error: 'Webhook body must be a JSON payload' });
      }

      const connector = await fastify
        .db('paas_connectors')
        .where({ code })
        .first<StoredConnectorRow>();

      if (!connector) {
        // Uniform 404: an unknown connector must not reveal which codes exist.
        return reply.code(404).send({ success: false, error: 'Unknown webhook endpoint' });
      }
      if (!(connector.enabled === true || connector.enabled === 1)) {
        return reply.code(404).send({ success: false, error: 'Unknown webhook endpoint' });
      }

      try {
        const secret = resolveWebhookSecret(
          { code: connector.code, secret_ref: connector.secret_ref ?? null },
          env
        );

        verifyWebhookRequest(
          {
            headers: request.headers as Record<string, string | string[] | undefined>,
            rawBody,
          },
          secret.trim()
        );

        let payload: unknown;
        try {
          payload = JSON.parse(rawBody.toString('utf8'));
        } catch {
          throw new PaasWebhookError('Webhook body is not valid JSON', 400, 'WEBHOOK_BODY_INVALID');
        }

        const updates = extractWorkloadUpdates(payload);
        const result = await applyWebhookUpdates(fastify.db, Number(connector.id), updates);

        // Append a redacted deployment event so the audit trail shows inbound provider activity
        // even when no workload row matched the delivered payload.
        await recordPaasActionLog(fastify.db, {
          connectorId: Number(connector.id),
          companyId: connector.company_id === null ? null : Number(connector.company_id),
          actorLogin: `webhook:${connector.code}`,
          action: 'sync',
          outcome: 'succeeded',
          externalRef: null,
          summary: summarizeWebhookError(
            `webhook delivery accepted: received=${updates.length} matched=${result.matched} updated=${result.updated} ignored=${result.ignored}`
          ),
        });

        return reply.send({
          success: true,
          data: {
            connector_code: connector.code,
            received: updates.length,
            matched: result.matched,
            updated: result.updated,
            ignored: result.ignored,
          },
        });
      } catch (error) {
        if (error instanceof PaasWebhookError) {
          return reply.code(error.statusCode).send({
            success: false,
            error: summarizeWebhookError(error),
            code: error.code,
          });
        }
        request.log.error({ err: error, connectorCode: code }, 'paas webhook processing failed');
        return reply.code(500).send({
          success: false,
          error: 'Webhook processing failed',
        });
      }
    }
  );

  // Exposed for observability only - never includes any secret material.
  fastify.get('/api/paas/webhooks/health', async (_request, reply) => {
    noStore(reply);
    return reply.send({
      success: true,
      data: {
        enabled: true,
        freshness_ms: WEBHOOK_FRESHNESS_MS,
      },
    });
  });

  void config;
};
