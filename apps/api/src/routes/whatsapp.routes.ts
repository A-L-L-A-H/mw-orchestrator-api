/**
 * Backwards-compatible entry point for the WhatsApp HTTP surface.
 *
 * The routes were split into `./whatsapp/` by domain. This module stays as the import target used
 * by app.ts and the tests so the split is invisible to callers.
 */
export { whatsappRoutes } from './whatsapp/index.js';
