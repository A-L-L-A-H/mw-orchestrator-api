import type { FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';
import jwt from '@fastify/jwt';
import type { Role } from '@moonwitness/auth';
import { ROLES } from '@moonwitness/auth';
import {
  AccessGroup,
  Company,
  CompanyMembership,
  GroupMembership,
  ModelAccess,
} from '@moonwitness/orm-base';
import type { GroupModelGrant } from '../auth/policy.js';
import {
  bearerToken,
  resolveIdentityUser,
  verifyIdentityToken,
  type IdentityAuthConfig,
} from './identity-auth.plugin.js';

export interface AuthContext {
  userId: number;
  role: Role;
  partnerId?: number;
  companyId?: number;
  /** mw-identity tenant UUID when the request authenticated through the identity path. */
  identityTenantId?: string;
  groupPermissions: readonly GroupModelGrant[];
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the auth hook on every non-public route; null on public ones. */
    auth: AuthContext | null;
  }
}

export interface AuthPluginOptions {
  jwtSecret?: string;
  accessTtlSeconds: number;
  /** Optional mw-identity RS256 integration. When jwksUrl is empty, only HS256 is accepted. */
  identity?: IdentityAuthConfig;
}

const ISSUER = 'moonwitness';

/** Narrows an untrusted claim to a known role, using the shared allow-list from @moonwitness/auth. */
function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/** Routes reachable without a token. Logout is public: the refresh token is its credential. */
function isPublic(url: string): boolean {
  return (
    url === '/' ||
    url === '/health' ||
    url === '/livez' ||
    url === '/readyz' ||
    url === '/whatsapp/readyz' ||
    url === '/whatsapp/gowa/webhook/:deviceId' ||
    url === '/metrics' ||
    url.startsWith('/docs') ||
    url === '/auth/register' ||
    url === '/auth/login' ||
    url === '/auth/refresh' ||
    url === '/auth/logout' ||
    url === '/v1/models' ||
    url === '/v1/chat/completions' ||
    url === '/v1/usage' ||
    // PaaS provider webhooks authenticate with an HMAC signature over the raw body,
    // verified inside the route; a bearer token is not available to the provider.
    url.startsWith('/api/paas/webhooks/') ||
    url === '/api/paas/webhooks/health'
  );
}

export function validateJwtSecret(secret: string | undefined): string {
  if (!secret) {
    throw new Error(
      'JWT_SECRET is required. Generate a persistent value with node:crypto and set it in the repository .env.'
    );
  }
  if (secret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');
  return secret;
}

/**
 * Registers JWT support and a global guard that authenticates every request except the
 * public routes. Must be registered after the ORM plugin: it enriches `request.env`.
 */
const authPlugin: FastifyPluginAsync<AuthPluginOptions> = async (fastify, options) => {
  await fastify.register(jwt, {
    secret: validateJwtSecret(options.jwtSecret),
    // fast-jwt interprets numeric durations as milliseconds.
    sign: { algorithm: 'HS256', iss: ISSUER, expiresIn: options.accessTtlSeconds * 1000 },
    verify: { algorithms: ['HS256'], allowedIss: ISSUER },
  });

  fastify.decorateRequest('auth', null as unknown as AuthContext | null);

  fastify.addHook('onRequest', async (request, reply) => {
    const url = request.routeOptions.url;
    // Unmatched URLs fall through so they get a normal 404; CORS preflights carry no token.
    if (request.method === 'OPTIONS' || url === undefined || isPublic(url)) return;
    let userId: number | undefined;
    let externalRole: Role | undefined;
    let identityTenantId: string | undefined;

    // Branch on server config only, never on header presence (CodeQL js/user-controlled-bypass);
    // verifyIdentityToken returns null for an empty or malformed token.
    const claims = options.identity?.jwksUrl
      ? await verifyIdentityToken(bearerToken(request) ?? '', options.identity).catch(() => null)
      : null;
    if (claims) {
      // Machine credentials and ID tokens are not user sessions; accepting them
      // would give a service client a human user's company-scoped permissions.
      if (claims.machine || claims.tokenType === 'id') {
        return reply
          .code(401)
          .header('WWW-Authenticate', 'Bearer')
          .send({ success: false, error: 'Authentication required' });
      }
      try {
        const resolved = await resolveIdentityUser(claims);
        userId = resolved.userId;
        identityTenantId = claims.tenantId;
        // mw-identity roles are tenant-scoped (owner/admin/member/viewer). Only the
        // platform-admin flag grants cross-tenant administrator rights here.
        externalRole = claims.platformAdmin ? 'superadmin' : 'user';
      } catch (error) {
        request.log.warn({ err: error }, 'identity user provisioning failed');
        return reply
          .code(401)
          .header('WWW-Authenticate', 'Bearer')
          .send({ success: false, error: 'Authentication required' });
      }
    }

    if (userId === undefined) {
      try {
        const payload = await request.jwtVerify<{ sub: string; role: unknown }>();
        userId = Number(payload.sub);
        if (!Number.isInteger(userId) || userId < 1 || !isRole(payload.role)) {
          throw new Error('Malformed token claims');
        }
      } catch {
        return reply
          .code(401)
          .header('WWW-Authenticate', 'Bearer')
          .send({ success: false, error: 'Authentication required' });
      }
    }
    const UserModel = request.env.get('base.user');
    const user = (await UserModel.query()
      .findById(userId)
      .withGraphFetched('partner')) as unknown as
      | (InstanceType<typeof UserModel> & {
          role: Role;
          partner_id?: number;
          partner?: { id?: number; active?: boolean; company_id?: number };
        })
      | undefined;
    const partner = user?.partner;
    if (!user || user.active === false || !partner || partner.active === false) {
      return reply
        .code(401)
        .header('WWW-Authenticate', 'Bearer')
        .send({ success: false, error: 'Authentication required' });
    }
    const role: Role = externalRole ?? (String(user.role) as Role);
    if (!isRole(role)) {
      return reply
        .code(401)
        .header('WWW-Authenticate', 'Bearer')
        .send({ success: false, error: 'Authentication required' });
    }

    const partnerId = user.partner_id ?? partner.id;
    const requestedCompanyHeader = request.headers['x-company-id'];
    const parsedCompanyHeader =
      typeof requestedCompanyHeader === 'string' && /^\d+$/.test(requestedCompanyHeader)
        ? Number(requestedCompanyHeader)
        : undefined;
    if (requestedCompanyHeader !== undefined && parsedCompanyHeader === undefined) {
      return reply.code(403).send({ success: false, error: 'Company access denied' });
    }
    const companyMemberships = await CompanyMembership.query()
      .where({ user_id: userId, active: true })
      .orderBy('is_default', 'desc')
      .orderBy('company_id', 'asc')
      .select('company_id', 'is_default');
    if (companyMemberships.length === 0) {
      return reply.code(403).send({ success: false, error: 'No active company membership' });
    }
    const selectedMembership =
      parsedCompanyHeader !== undefined
        ? companyMemberships.find(({ company_id }) => company_id === parsedCompanyHeader)
        : (companyMemberships.find(({ is_default }) => is_default) ??
          companyMemberships.find(({ company_id }) => company_id === partner.company_id) ??
          companyMemberships[0]);
    if (parsedCompanyHeader !== undefined && !selectedMembership) {
      return reply.code(403).send({ success: false, error: 'Company access denied' });
    }
    const companyId = selectedMembership?.company_id;
    if (
      companyId !== undefined &&
      !(await Company.query().where({ id: companyId, active: true }).first())
    ) {
      return reply.code(403).send({ success: false, error: 'Company access denied' });
    }

    let groupPermissions: GroupModelGrant[] = [];
    if (role === 'user') {
      const memberships = await GroupMembership.query()
        .where({ user_id: userId, active: true })
        .select('group_id');
      const groupIds = memberships.map(({ group_id }) => group_id);
      if (groupIds.length > 0) {
        const activeGroups = await AccessGroup.query()
          .whereIn('id', groupIds)
          .where({ active: true })
          .select('id');
        const activeGroupIds = activeGroups.map(({ id }) => id);
        if (activeGroupIds.length > 0) {
          const grants = await ModelAccess.query()
            .whereIn('group_id', activeGroupIds)
            .where({ active: true })
            .select('model_name', 'read', 'create', 'write', 'unlink');
          groupPermissions = grants.map((grant) => ({
            model_name: grant.model_name,
            read: grant.read,
            create: grant.create,
            write: grant.write,
            unlink: grant.unlink,
          }));
        }
      }
    }

    request.auth = {
      userId,
      role,
      partnerId,
      companyId,
      ...(identityTenantId === undefined ? {} : { identityTenantId }),
      groupPermissions,
    };
    request.env = request.env.withContext({ userId, role, companyId });
  });
};

export default fp(authPlugin, { name: 'moonwitness-auth' });
