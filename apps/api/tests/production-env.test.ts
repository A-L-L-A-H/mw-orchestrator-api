import { describe, expect, it } from 'vitest';
import { validateProductionEnv } from '../src/config/production-env.js';

const VALID_ENV = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://moonwitness:secret@postgres.example:5432/moonwitness',
  JWT_SECRET: 'jwt-secret-that-is-at-least-32-characters-long',
  SUPERADMIN_PASSWORD: 'superadmin-password-that-is-at-least-32-characters',
  METRICS_TOKEN: 'metrics-token-that-is-at-least-32-characters',
  WHATSAPP_GATEWAY_URL: 'https://wa.example.com',
  WHATSAPP_GATEWAY_USERNAME: 'gateway-user',
  WHATSAPP_GATEWAY_PASSWORD: 'gateway-password',
  ATTACHMENT_S3_ENDPOINT: 'https://s3.example.com',
  ATTACHMENT_S3_BUCKET: 'moonwitness-attachments',
  ATTACHMENT_S3_ACCESS_KEY: 'access-key',
  ATTACHMENT_S3_SECRET_KEY: 'secret-key',
  NEXT_PUBLIC_SITE_URL: 'https://app.example.com',
  WHATSAPP_WEBHOOK_SECRET: 'webhook-secret-that-is-at-least-32-characters',
  LOG_PRETTY: 'false',
  LOG_TO_FILE: 'false',
  PRINT_ROUTES: 'false',
  ATTACHMENT_STORAGE_DRIVER: 's3',
} as const;

describe('validateProductionEnv', () => {
  it('accepts a complete production contract', () => {
    expect(() => validateProductionEnv({ ...VALID_ENV })).not.toThrow();
  });

  it('ignores non-production environments', () => {
    expect(() => validateProductionEnv({ NODE_ENV: 'development' })).not.toThrow();
  });

  it('rejects a missing required variable', () => {
    const env = { ...VALID_ENV };
    delete (env as Record<string, string>).JWT_SECRET;
    expect(() => validateProductionEnv(env)).toThrow('JWT_SECRET is required in production');
  });

  it('rejects short secrets', () => {
    expect(() => validateProductionEnv({ ...VALID_ENV, JWT_SECRET: 'short' })).toThrow(
      'JWT_SECRET must be at least 32 characters in production'
    );
  });

  it('requires HTTPS for public URLs', () => {
    expect(() =>
      validateProductionEnv({ ...VALID_ENV, NEXT_PUBLIC_SITE_URL: 'http://app.example.com' })
    ).toThrow('NEXT_PUBLIC_SITE_URL must use HTTPS in production');
  });

  it('requires production logging and route settings', () => {
    expect(() => validateProductionEnv({ ...VALID_ENV, PRINT_ROUTES: 'true' })).toThrow(
      'Production requires PRINT_ROUTES=false'
    );
  });
});
