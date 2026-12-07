import Fastify, { LogController } from 'fastify';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { createLocalAiRuntime, type LocalAiRuntime } from '@moonwitness/local-ai';
import { randomUUID } from 'node:crypto';
import cors from '@fastify/cors';
import sensible from '@fastify/sensible';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import rateLimit from '@fastify/rate-limit';
import ormPlugin from './plugins/orm.plugin.js';
import authPlugin, { validateJwtSecret } from './plugins/auth.plugin.js';
import { authRoutes } from './routes/auth.routes.js';
import { genericRoutes } from './routes/generic.routes.js';
import { healthRoutes } from './routes/health.routes.js';
import { jobsRoutes } from './routes/jobs.routes.js';
import { notificationRoutes } from './routes/notification.routes.js';
import { whatsappRoutes } from './routes/whatsapp.routes.js';
import { workflowRoutes } from './routes/workflow.routes.js';
import { projectPlanSyncRoutes } from './routes/project-plan-sync.routes.js';
import { projectTelemetryRoutes } from './routes/project-telemetry.routes.js';
import { corpusRoutes } from './routes/corpus.routes.js';
import { evidenceRoutes } from './routes/evidence.routes.js';
import { researchExplanationRoutes } from './routes/research-explanation.routes.js';
import { researchActorIdentityRoutes } from './routes/research-actor-identity.routes.js';
import { researchDuplicateCandidateRoutes } from './routes/research-duplicate-candidates.routes.js';
import { researchReviewRoutes } from './routes/research-review.routes.js';
import { researchPrivacyRoutes } from './routes/research-privacy.routes.js';
import { researchWitnessRoutes } from './routes/research-witness.routes.js';
import { conceptProfileRoutes } from './routes/concept-profile.routes.js';
import { storyWorkbenchRoutes } from './routes/story-workbench.routes.js';
import { localRetrievalRoutes } from './routes/local-retrieval.routes.js';
import { localAiSuggestionRoutes } from './routes/local-ai-suggestion.routes.js';
import { aiProviderRoutes } from './routes/ai-provider.routes.js';
import { gatewayChatRoutes } from './routes/gateway-chat.routes.js';
import { gatewayModelsRoutes } from './routes/gateway-models.routes.js';
import { gatewayUsageRoutes } from './routes/gateway-usage.routes.js';
import { gatewayCostsRoutes } from './routes/gateway-costs.routes.js';
import { aiUsageExportRoutes } from './routes/ai-usage-export.routes.js';
import { aiGatewayKeyRoutes } from './routes/ai-gateway-key.routes.js';
import { aiGatewayPricingRoutes } from './routes/ai-gateway-pricing.routes.js';
import { aiGatewayQuotaRoutes } from './routes/ai-gateway-quota.routes.js';
import { aiGatewaySettingsRoutes } from './routes/ai-gateway-settings.routes.js';
import { aiGatewayDashboardRoutes } from './routes/ai-gateway-dashboard.routes.js';
import { aiProviderHealthRoutes } from './routes/ai-provider-health.routes.js';
import { paasRoutes } from './routes/paas.routes.js';
import { paasWebhookRoutes } from './routes/paas-webhook.routes.js';
import type { PaasDriverRegistry, PaasEnvConfig } from './paas/index.js';
import aiRoutingPlugin from './plugins/ai-routing.fastify.js';
import type { AiProviderQuery } from './plugins/ai-routing.plugin.js';
import { readAiRoutingConfig } from './config/ai-routing.js';
import { createUsageRecorder } from '@moonwitness/orm-ai-usage';
import { createRouteEventLogger } from './ai/gateway-observability.js';
import { ensureResearchReviewWorkflow } from './research-review-workflow.js';
import { ensurePaasApprovalWorkflow } from './paas/approval-workflow.js';
import { config, localAiConfig, aiRoutingConfig, aiRoutingMode } from './config/env.js';
import { checkWhatsAppGatewayVersion } from './whatsapp/version-guard.js';
import { whatsappLogErrorContext } from './whatsapp/log-redaction.js';
import {
  LocalFileAttachmentStorage,
  S3AttachmentStorage,
  closeS3AttachmentStorage,
  type AttachmentStorage,
} from '@moonwitness/orm-storage';
import { createDatabase } from './database/knex.js';
import { databaseErrorCode, databaseErrorContext } from './database/errors.js';
import type { Knex } from 'knex';
import { initializeSuperadminPassword } from '@moonwitness/orm-base';
import { installAddons } from '@moonwitness/orm';
import { createAuthService } from '@moonwitness/auth';
import { addonManifests } from './addon-registry.js';

import { createLogger, type LogLevel } from '@moonwitness/logger';
import { installPrivacySafeNotFoundHandler } from './not-found.js';
import { isRecord } from '@moonwitness/types';
import observabilityPlugin from './plugins/observability.plugin.js';
import { createAttachmentStorage } from './storage/attachment-storage.js';
import { createAttachmentScanner, type AttachmentScanner } from './whatsapp/clamav-scanner.js';
import type { createVideoPoster } from './whatsapp/media-thumbnail.js';

declare module 'fastify' {
  interface FastifyInstance {
    localAi: LocalAiRuntime;
  }
}

function errorProperty(error: unknown, key: string): unknown {
  return isRecord(error) && key in error ? error[key] : undefined;
}

export interface BuildAppOptions {
  db?: Knex;
  /** Overrides SUPERADMIN_PASSWORD (used by tests). */
  superadminPassword?: string;
  /** Overrides JWT_SECRET (used by tests). */
  jwtSecret?: string;
  /** Overrides AUTH_LOGIN_RATE_MAX (used by tests). */
  loginRateMax?: number;
  metricsToken?: string;
  /** Overrides the WhatsApp gateway probe for isolated tests. */
  checkWhatsAppGateway?: () => Promise<boolean>;
  /** Overrides attachment storage for isolated tests or custom providers. */
  attachmentStorage?: AttachmentStorage;
  /** Overrides the malware scanner for isolated tests. */
  attachmentScanner?: AttachmentScanner | null;
  /** Overrides video poster generation for isolated tests. */
  createVideoPoster?: typeof createVideoPoster;
  // Overrides contact avatar CDN access for isolated tests.
  fetchContactAvatar?: typeof fetch;
  /** Overrides AI routing provider discovery for isolated tests. */
  aiRoutingProviders?: AiProviderQuery | null;
  /** Overrides the outbound fetch used by the routed AI runtime for isolated tests. */
  aiRoutingFetch?: typeof fetch;
  /**
   * Overrides the environment each provider's `secret_ref` is resolved against.
   *
   * Defaults to `process.env` in production. Injected so a test can prove a stored `secret_ref`
   * reaches the provider as a bearer token without mutating the real process environment.
   */
  aiRoutingEnvironment?: Readonly<Record<string, string | undefined>>;
  /** @deprecated Use attachmentStorage; retained for existing test/app callers. */
  attachmentStorageDirectory?: string;
  /** Overrides PaaS outbound fetch for isolated tests. */
  paasFetch?: typeof fetch;
  /** Overrides PaaS runtime egress/timeout configuration for isolated tests. */
  paasConfig?: PaasEnvConfig;
  /** Overrides PaaS encrypted vault path for isolated tests. */
  paasVaultPath?: string;
  /** Overrides PaaS driver registry for isolated tests. */
  paasDrivers?: PaasDriverRegistry;
  /** Overrides environment variables resolved by PaaS connectors for isolated tests. */
  paasEnvironment?: Readonly<Record<string, string | undefined>>;
}

function requestIdFromHeader(value: string | string[] | undefined): string | null {
  const candidate = Array.isArray(value) ? value[0] : value;
  return candidate && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/u.test(candidate) ? candidate : null;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const authConfig = config.auth ?? {
    accessTtlSeconds: 15 * 60,
    refreshTtlSeconds: 14 * 24 * 60 * 60,
    loginRateMax: 10,
  };
  const jwtSecret = validateJwtSecret(options.jwtSecret ?? authConfig.jwtSecret);
  const superadminPassword = options.superadminPassword ?? config.superadminPassword;
  if (superadminPassword && (superadminPassword.length < 6 || superadminPassword.length > 1024)) {
    throw new Error('SUPERADMIN_PASSWORD must be between 6 and 1024 characters when configured');
  }

  const db = options.db ?? createDatabase();
  try {
    await installAddons(db, addonManifests);
    await ensureResearchReviewWorkflow(db);
    await ensurePaasApprovalWorkflow(db);
    await initializeSuperadminPassword(superadminPassword);
  } catch (error) {
    if (!options.db) await db.destroy();
    throw error;
  }
  const appLogger: FastifyBaseLogger = createLogger({
    name: 'api',
    level: (config.log?.level as LogLevel) ?? (config.env === 'test' ? 'silent' : 'info'),
    logDir: config.log?.dir,
    logFileName: config.log?.fileName,
    enableFile: config.log?.enableFile,
    prettyPrint: config.log?.prettyPrint,
  });

  const app = Fastify({
    bodyLimit: 1024 * 1024,
    handlerTimeout: 120_000, // 2 minutes; SSE handlers call reply.hijack() and remain uncapped
    requestIdHeader: false,
    logController: new LogController({ disableRequestLogging: true }),
    genReqId: (request) => requestIdFromHeader(request.headers['x-request-id']) ?? randomUUID(),
    loggerInstance: appLogger,
    ajv: {
      customOptions: {
        coerceTypes: false,
      },
    },
  });
  app.decorate('localAi', createLocalAiRuntime(localAiConfig));

  app.addHook('onResponse', async (request, reply) => {
    request.log.info({ req: request, res: { statusCode: reply.statusCode } }, 'request completed');
  });

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('x-request-id', request.id);
    return payload;
  });

  await app.register(observabilityPlugin);

  // Collect routes (registered before any route) for a readable startup listing
  const routes: { method: string; url: string }[] = [];
  app.decorate('routeList', routes);
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      if (method === 'HEAD' || route.url.startsWith('/docs/static')) continue;
      routes.push({ method, url: route.url });
    }
  });

  // Security & utility plugins
  await app.register(cors, { origin: true });
  await app.register(sensible);

  // Swagger Documentation
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Fastify Objection Knex - Enterprise ORM API',
        description:
          'High-performance Bun REST and JSON-RPC API built with @moonwitness/orm and Fastify.',
        version: '1.0.0',
      },
      servers: [{ url: 'http://localhost:3000', description: 'Local development' }],
      tags: [
        { name: 'Auth', description: 'Login, token refresh and current user' },
        { name: 'ORM', description: 'Generic CRUD and RPC endpoints' },
        { name: 'System', description: 'Health and status checks' },
      ],
      components: {
        securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      },
      security: [{ bearerAuth: [] }],
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
    staticCSP: true,
  });

  // Enterprise ORM Plugin (registers Knex, Objection, Environment, and models)
  await app.register(ormPlugin, { db });
  app.addHook('onClose', async () => db.destroy());

  // Authentication: after the ORM plugin (it enriches request.env), before any route.
  await app.register(rateLimit, { global: false });
  await app.register(authPlugin, {
    jwtSecret,
    accessTtlSeconds: authConfig.accessTtlSeconds,
    identity: {
      jwksUrl: authConfig.identity?.jwksUrl ?? '',
      issuer: authConfig.identity?.issuer ?? '',
      audience: authConfig.identity?.audience ?? 'mw-identity',
      tenantClaim: authConfig.identity?.tenantClaim ?? 'tid',
    },
  });

  // Routed AI: after the ORM plugin because the provider catalog lives in the database.
  // `AI_ROUTING_MODE` defaults to `disabled`, and only then is the catalog ever queried.
  const routedAiConfig = aiRoutingConfig ?? readAiRoutingConfig({});
  await app.register(aiRoutingPlugin, {
    config: routedAiConfig,
    mode: aiRoutingMode,
    ...(options.aiRoutingFetch === undefined ? {} : { fetch: options.aiRoutingFetch }),
    ...(options.aiRoutingProviders === undefined ? {} : { providers: options.aiRoutingProviders }),
    ...(options.aiRoutingEnvironment === undefined
      ? {}
      : { environment: options.aiRoutingEnvironment }),
    // Usage is telemetry, not a request dependency: a write failure is logged and dropped by
    // the recorder. The factory receives the same rows the runtime used, so model_key and
    // cost_unit describe the provider that actually served the attempt.
    usage: (companyId, rows) =>
      createUsageRecorder(app.db, {
        companyId,
        modelFor: (providerId) => rows.find((row) => row.code === providerId)?.model ?? undefined,
        costFor: (providerId) => rows.find((row) => row.code === providerId)?.cost_per_request ?? 0,
        onError: (error) =>
          app.log.warn(
            { companyId, error: error instanceof Error ? error.message : 'unknown' },
            'AI usage event could not be recorded'
          ),
      }),
    // Opt-in request logging (gateway observability). The gateway tenant setting gates it.
    // The logger resolves per-company so a tenant who enables it gets their rows, while an
    // operator who never toggles it pays no I/O. Gateway events carry a requestId that the
    // logger stores for traceability.
    requestLogs: (companyId) => createRouteEventLogger(app.db, companyId),
  });

  // Error handling
  app.setErrorHandler((error, request, reply) => {
    const isWhatsAppRoute = request.routeOptions.url?.startsWith('/whatsapp/') === true;
    const code = databaseErrorCode(error);
    if (code) {
      // Driver errors can contain SQL bindings, including password hashes.
      const name = errorProperty(error, 'name');
      request.log.error({ name, ...databaseErrorContext(error) }, 'Database request failed');
      const conflict =
        name === 'UniqueViolationError' ||
        code === '23505' ||
        code === 'SQLITE_CONSTRAINT_UNIQUE' ||
        code === 'SQLITE_BUSY' ||
        code === 'SQLITE_BUSY_SNAPSHOT';
      return reply.status(conflict ? 409 : 500).send({
        success: false,
        error: conflict
          ? code === 'SQLITE_BUSY' || code === 'SQLITE_BUSY_SNAPSHOT'
            ? 'Database is busy; retry the request'
            : 'Unique constraint violation'
          : 'Database request failed',
      });
    }
    if (isWhatsAppRoute) {
      request.log.error({ error: whatsappLogErrorContext(error) }, 'WhatsApp request failed');
    } else {
      request.log.error(error);
    }

    // Objection.js ValidationError
    if (errorProperty(error, 'name') === 'ValidationError') {
      const message = error instanceof Error ? error.message : 'Validation failed';
      return reply.status(400).send({
        success: false,
        error: isWhatsAppRoute ? 'Invalid WhatsApp request' : message,
        type: 'ValidationError',
        ...(isWhatsAppRoute ? {} : { data: errorProperty(error, 'data') }),
      });
    }

    const statusCode = errorProperty(error, 'statusCode');
    return reply.status(typeof statusCode === 'number' ? statusCode : 500).send({
      success: false,
      error: isWhatsAppRoute
        ? 'WhatsApp request failed'
        : error instanceof Error
          ? error.message
          : 'Internal Server Error',
    });
  });

  installPrivacySafeNotFoundHandler(app);

  const attachmentStorage =
    options.attachmentStorage ??
    (options.attachmentStorageDirectory
      ? new LocalFileAttachmentStorage(options.attachmentStorageDirectory)
      : createAttachmentStorage());
  if (attachmentStorage instanceof S3AttachmentStorage) {
    app.addHook('onClose', async () => closeS3AttachmentStorage(attachmentStorage));
  }

  // Install the handler before route plugins inherit their error handling scope.
  await app.register(healthRoutes, {
    metricsToken: options.metricsToken ?? config.metricsToken,
    checkWhatsAppGateway: options.checkWhatsAppGateway ?? (() => checkWhatsAppGatewayVersion()),
    checkAttachmentStorage: async () => {
      await attachmentStorage.checkReady?.();
      return true;
    },
  });
  await app.register(authRoutes, {
    authService: createAuthService({
      refreshTtlSeconds: authConfig.refreshTtlSeconds,
      refreshTokenSecret: jwtSecret,
    }),
    accessTtlSeconds: authConfig.accessTtlSeconds,
    loginRateMax: options.loginRateMax ?? authConfig.loginRateMax,
  });
  await app.register(genericRoutes, {
    attachmentStorage,
  });
  await app.register(whatsappRoutes, {
    attachmentStorage,
    attachmentScanner:
      options.attachmentScanner === undefined
        ? createAttachmentScanner()
        : options.attachmentScanner,
    createVideoPoster: options.createVideoPoster,
    fetchContactAvatar: options.fetchContactAvatar,
  });
  await app.register(jobsRoutes);
  await app.register(notificationRoutes);
  await app.register(workflowRoutes);
  await app.register(projectPlanSyncRoutes);
  await app.register(projectTelemetryRoutes);
  await app.register(corpusRoutes);
  await app.register(evidenceRoutes);
  await app.register(researchExplanationRoutes);
  await app.register(researchActorIdentityRoutes);
  await app.register(researchDuplicateCandidateRoutes);
  await app.register(researchReviewRoutes);
  await app.register(researchPrivacyRoutes);
  await app.register(researchWitnessRoutes);
  await app.register(conceptProfileRoutes);
  await app.register(storyWorkbenchRoutes);
  await app.register(localRetrievalRoutes);
  await app.register(localAiSuggestionRoutes);
  await app.register(aiProviderRoutes, {
    egress: routedAiConfig.egress,
    allowedHosts: routedAiConfig.allowedHosts,
  });

  // Public gateway routes (customer-facing, key-authenticated)
  await app.register(gatewayModelsRoutes);
  await app.register(gatewayChatRoutes, { config: routedAiConfig });
  await app.register(gatewayUsageRoutes);

  // Company-scoped admin routes (JWT-authenticated)
  await app.register(gatewayCostsRoutes);
  await app.register(aiUsageExportRoutes);
  await app.register(aiGatewayKeyRoutes);

  // Billing admin routes (superadmin/billing_admin only)
  await app.register(aiGatewayPricingRoutes);
  await app.register(aiGatewayQuotaRoutes);
  await app.register(aiGatewaySettingsRoutes);
  await app.register(aiGatewayDashboardRoutes);

  // Operator/superadmin routes
  await app.register(aiProviderHealthRoutes);
  await app.register(paasRoutes, {
    config: options.paasConfig,
    vaultPath: options.paasVaultPath,
    drivers: options.paasDrivers,
    fetchImpl: options.paasFetch,
    environment: options.paasEnvironment,
  });
  await app.register(paasWebhookRoutes, {
    config: options.paasConfig,
    environment: options.paasEnvironment,
  });

  return app;
}
