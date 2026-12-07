import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { whatsappRoutes } from '../src/routes/whatsapp.routes.js';
import baseline from './fixtures/whatsapp-routes.baseline.json';

/**
 * Fastify matches routes in registration order, so splitting the WhatsApp routes into separate
 * modules must not reorder them.
 *
 * This uses the onRoute hook rather than app.printRoutes(): printRoutes renders the radix tree,
 * which sorts siblings, so it cannot observe registration order at all. onRoute fires as each
 * route is added, which is the order the router actually consults.
 *
 * To accept an intentional routing change, regenerate with:
 *   UPDATE_WHATSAPP_ROUTE_SNAPSHOT=1 bun --filter @moonwitness/api test -- tests/whatsapp-routes.snapshot.test.ts
 */
describe('whatsapp route table', () => {
  it('registers the same routes in the same order', async () => {
    const app = Fastify({ logger: false });
    const registrationOrder: string[] = [];
    app.addHook('onRoute', (route) => {
      registrationOrder.push(`${route.method} ${route.url}`);
    });
    await app.register(whatsappRoutes, {
      attachmentStorage: {
        put: async () => Promise.reject(new Error('not used in this test')),
        get: async () => Promise.reject(new Error('not used in this test')),
        delete: async () => Promise.reject(new Error('not used in this test')),
      } as never,
    });
    await app.close();

    const snapshot = registrationOrder;

    if (process.env.UPDATE_WHATSAPP_ROUTE_SNAPSHOT === '1') {
      const { writeFile } = await import('node:fs/promises');
      await writeFile(
        new URL('./fixtures/whatsapp-routes.baseline.json', import.meta.url),
        `${JSON.stringify(snapshot, null, 2)}\n`
      );
      return;
    }

    expect(snapshot).toEqual(baseline);
  });
});
