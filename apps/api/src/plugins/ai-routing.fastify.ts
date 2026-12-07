import fp from 'fastify-plugin';
import type { FastifyPluginAsync } from 'fastify';
import { createCatalogProviderQuery } from '../ai/catalog.js';
import {
  createRoutedAiRuntime,
  type AiRuntimeOptions,
  type RoutedAiRuntime,
} from './ai-routing.plugin.js';
import type { AiRoutingEnvConfig } from '../config/ai-routing.js';

declare module 'fastify' {
  interface FastifyInstance {
    ai: RoutedAiRuntime;
  }
}

export interface AiRoutingPluginOptions {
  readonly config: AiRoutingEnvConfig;
  readonly mode: 'disabled' | 'routed';
  /** Overrides the catalog query for isolated tests. */
  readonly providers?: AiRuntimeOptions['providers'];
  /**
   * Environment each provider's `secret_ref` is resolved against; defaults to `process.env`.
   *
   * This seam has to be declared here and forwarded below. Omitting it does not fail loudly —
   * the option is simply dropped and every request goes out unauthenticated, which looks like
   * a provider outage rather than a wiring mistake.
   */
  readonly environment?: AiRuntimeOptions['environment'];
  /** Opt-in usage persistence. `app.ts` supplies it from the installed usage add-on. */
  readonly usage?: AiRuntimeOptions['usage'];
  /** Opt-in request logging (gateway observability). `app.ts` supplies it from the gateway add-on. */
  readonly requestLogs?: AiRuntimeOptions['requestLogs'];
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

/**
 * Decorates `fastify.ai`.
 *
 * Kept separate from `apps/api/src/app.ts` so the runtime, the catalog merge rule, and the
 * disabled-by-default behaviour are testable without building a database-backed application.
 */
const aiRoutingPlugin: FastifyPluginAsync<AiRoutingPluginOptions> = async (fastify, options) => {
  const runtime = createRoutedAiRuntime({
    config: options.config,
    mode: options.mode,
    providers:
      options.providers === undefined ? createCatalogProviderQuery(fastify.db) : options.providers,
    logger: fastify.log,
    ...(options.environment === undefined ? {} : { environment: options.environment }),
    ...(options.usage === undefined ? {} : { usage: options.usage }),
    ...(options.requestLogs === undefined ? {} : { requestLogs: options.requestLogs }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  fastify.decorate('ai', runtime);
};

export default fp(aiRoutingPlugin, { name: 'moonwitness-ai-routing' });
