import { requireProductionDatabaseUrl } from './production.js';

const REQUIRED_PRODUCTION_VARIABLES = [
  'DATABASE_URL',
  'JWT_SECRET',
  'SUPERADMIN_PASSWORD',
  'ATTACHMENT_S3_ENDPOINT',
  'ATTACHMENT_S3_BUCKET',
  'ATTACHMENT_S3_ACCESS_KEY',
  'ATTACHMENT_S3_SECRET_KEY',
] as const;

// The orchestrator API can run without the separate Board frontend or WhatsApp
// gateway. When either integration is enabled, all of its settings remain required.
const WHATSAPP_GATEWAY_VARIABLES = [
  'WHATSAPP_GATEWAY_URL',
  'WHATSAPP_GATEWAY_USERNAME',
  'WHATSAPP_GATEWAY_PASSWORD',
] as const;

function requireNonEmpty(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required in production`);
  return value;
}

function requireLongSecret(env: NodeJS.ProcessEnv, name: string): string {
  const value = requireNonEmpty(env, name);
  if (value.length < 32) throw new Error(`${name} must be at least 32 characters in production`);
  return value;
}

function requireHttpsUrl(env: NodeJS.ProcessEnv, name: string, allowLoopback = false): string {
  const value = requireNonEmpty(env, name);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL in production`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`${name} must use HTTPS in production`);
  }
  if (!allowLoopback && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    throw new Error(`${name} must not target a loopback host in production`);
  }
  return value;
}

export function validateProductionEnv(env: NodeJS.ProcessEnv): void {
  if (env.NODE_ENV !== 'production') return;

  for (const name of REQUIRED_PRODUCTION_VARIABLES) requireNonEmpty(env, name);
  requireProductionDatabaseUrl(env);
  requireLongSecret(env, 'JWT_SECRET');
  requireLongSecret(env, 'SUPERADMIN_PASSWORD');
  requireLongSecret(env, 'METRICS_TOKEN');
  requireHttpsUrl(env, 'ATTACHMENT_S3_ENDPOINT');

  if (env.WHATSAPP_GATEWAY_USERNAME?.trim()) {
    for (const name of WHATSAPP_GATEWAY_VARIABLES) requireNonEmpty(env, name);
    requireHttpsUrl(env, 'WHATSAPP_GATEWAY_URL');
  }

  const siteUrl = env.NEXT_PUBLIC_SITE_URL?.trim();
  if (siteUrl) requireHttpsUrl(env, 'NEXT_PUBLIC_SITE_URL');

  const webhookUrl = env.WHATSAPP_WEBHOOK_URL?.trim();
  if (webhookUrl) {
    requireHttpsUrl(env, 'WHATSAPP_WEBHOOK_URL');
    requireLongSecret(env, 'WHATSAPP_WEBHOOK_SECRET');
  }

  if ((env.LOG_PRETTY ?? 'false') !== 'false' || (env.LOG_TO_FILE ?? 'false') !== 'false') {
    throw new Error('Production logging requires LOG_PRETTY=false and LOG_TO_FILE=false');
  }
  if ((env.PRINT_ROUTES ?? 'false') !== 'false') {
    throw new Error('Production requires PRINT_ROUTES=false');
  }
  if ((env.ATTACHMENT_STORAGE_DRIVER ?? 's3') !== 's3') {
    throw new Error('Production requires ATTACHMENT_STORAGE_DRIVER=s3');
  }
}
