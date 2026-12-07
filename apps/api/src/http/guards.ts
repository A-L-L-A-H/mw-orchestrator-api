import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * Resolves the caller's active company, replying 401/403 and returning null when it is missing.
 * Centralised so every company-scoped route answers with the same status codes and shape.
 */
export function requireCompany(request: FastifyRequest, reply: FastifyReply): number | null {
  const companyId = request.auth?.companyId;
  if (!companyId) {
    reply
      .code(request.auth ? 403 : 401)
      .send({ success: false, error: 'Active company is required' });
    return null;
  }
  return companyId;
}
