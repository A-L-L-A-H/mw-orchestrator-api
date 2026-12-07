import type { FastifyReply } from 'fastify';

/**
 * Marks a response as private and uncacheable. Any payload that depends on the caller's
 * identity or company must use this: a missing header is a silent data leak through shared
 * caches, so the string literals are centralised rather than repeated per route.
 */
export function noStore(reply: FastifyReply): FastifyReply {
  return reply.header('Cache-Control', 'private, no-store');
}

/** Marks a response as private and uncacheable while also sending a body. */
export function sendNoStore(reply: FastifyReply, payload: unknown): unknown {
  return noStore(reply).send(payload);
}
