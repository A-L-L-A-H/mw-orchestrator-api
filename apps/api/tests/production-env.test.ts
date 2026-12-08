import { describe, expect, it } from 'vitest';
import { validateProductionEnv } from '../src/config/production-env.js';
import { validateWhatsAppProductionConfig } from '../src/whatsapp/config.js';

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

const MINIMAL_STANDALONE_API_ENV = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://moonwitness:secret@postgres.example:5432/moonwitness',
  JWT_SECRET: 'jwt-secret-that-is-at-least-32-characters-long',
  SUPERADMIN_PASSWORD: 'superadmin-password-that-is-at-least-32-characters',
  METRICS_TOKEN: 'metrics-token-that-is-at-least-32-characters',
  ATTACHMENT_S3_ENDPOINT: 'https://s3.example.com',
  ATTACHMENT_S3_BUCKET: 'moonwitness-attachments',
  ATTACHMENT_S3_ACCESS_KEY: 'access-key',
  ATTACHMENT_S3_SECRET_KEY: 'secret-key',
  LOG_PRETTY: 'false',
  LOG_TO_FILE: 'false',
  PRINT_ROUTES: 'false',
  ATTACHMENT_STORAGE_DRIVER: 's3',
  // WhatsApp gateway intentionally omitted for standalone API deploy
  // WHATSAPP_GATEWAY_USERNAME is unset
} as const;

describe('validateProductionEnv', () => {
  it('accepts a complete production contract with WhatsApp gateway', () => {
    expect(() => validateProductionEnv({ ...VALID_ENV })).not.toThrow();
  });

  it('accepts minimal standalone API deploy (no WhatsApp gateway)', () => {
    expect(() => validateProductionEnv({ ...MINIMAL_STANDALONE_API_ENV })).not.toThrow();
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
    expect(() => validateProductionEnv({ ...VALID_ENV, SUPERADMIN_PASSWORD: 'short' })).toThrow(
      'SUPERADMIN_PASSWORD must be at least 32 characters in production'
    );
    expect(() => validateProductionEnv({ ...VALID_ENV, METRICS_TOKEN: 'short' })).toThrow(
      'METRICS_TOKEN must be at least 32 characters in production'
    );
  });

  it('requires HTTPS for public URLs', () => {
    expect(() =>
      validateProductionEnv({ ...VALID_ENV, NEXT_PUBLIC_SITE_URL: 'http://app.example.com' })
    ).toThrow('NEXT_PUBLIC_SITE_URL must use HTTPS in production');
    expect(() =>
      validateProductionEnv({ ...VALID_ENV, ATTACHMENT_S3_ENDPOINT: 'http://s3.example.com' })
    ).toThrow('ATTACHMENT_S3_ENDPOINT must use HTTPS in production');
    expect(() =>
      validateProductionEnv({ ...VALID_ENV, WHATSAPP_GATEWAY_URL: 'http://wa.example.com' })
    ).toThrow('WHATSAPP_GATEWAY_URL must use HTTPS in production');
  });

  it('rejects loopback hosts for public URLs in production', () => {
    expect(() =>
      validateProductionEnv({ ...VALID_ENV, NEXT_PUBLIC_SITE_URL: 'https://localhost' })
    ).toThrow('NEXT_PUBLIC_SITE_URL must not target a loopback host in production');
    expect(() =>
      validateProductionEnv({ ...VALID_ENV, ATTACHMENT_S3_ENDPOINT: 'https://127.0.0.1:9000' })
    ).toThrow('ATTACHMENT_S3_ENDPOINT must not target a loopback host in production');
  });

  it('requires production logging and route settings', () => {
    expect(() => validateProductionEnv({ ...VALID_ENV, PRINT_ROUTES: 'true' })).toThrow(
      'Production requires PRINT_ROUTES=false'
    );
    expect(() => validateProductionEnv({ ...VALID_ENV, LOG_PRETTY: 'true' })).toThrow(
      'Production logging requires LOG_PRETTY=false and LOG_TO_FILE=false'
    );
    expect(() => validateProductionEnv({ ...VALID_ENV, LOG_TO_FILE: 'true' })).toThrow(
      'Production logging requires LOG_PRETTY=false and LOG_TO_FILE=false'
    );
    expect(() =>
      validateProductionEnv({ ...VALID_ENV, ATTACHMENT_STORAGE_DRIVER: 'local' })
    ).toThrow('Production requires ATTACHMENT_STORAGE_DRIVER=s3');
  });

  it('requires WhatsApp gateway vars when username is set', () => {
    expect(() =>
      validateProductionEnv({
        ...MINIMAL_STANDALONE_API_ENV,
        WHATSAPP_GATEWAY_USERNAME: 'user',
      })
    ).toThrow('WHATSAPP_GATEWAY_URL is required in production');
    expect(() =>
      validateProductionEnv({
        ...MINIMAL_STANDALONE_API_ENV,
        WHATSAPP_GATEWAY_USERNAME: 'user',
        WHATSAPP_GATEWAY_URL: 'https://wa.example.com',
      })
    ).toThrow('WHATSAPP_GATEWAY_PASSWORD is required in production');
  });

  it('requires webhook secret to be at least 32 chars when webhook URL is set', () => {
    expect(() =>
      validateProductionEnv({
        ...VALID_ENV,
        WHATSAPP_WEBHOOK_URL: 'https://api.example.com',
        WHATSAPP_WEBHOOK_SECRET: 'short',
      })
    ).toThrow('WHATSAPP_WEBHOOK_SECRET must be at least 32 characters in production');
  });
});

describe('validateWhatsAppProductionConfig - standalone API boot behavior', () => {
  it('allows boot when WhatsApp gateway username is unset', () => {
    expect(() =>
      validateWhatsAppProductionConfig({
        NODE_ENV: 'production',
        // WHATSAPP_GATEWAY_USERNAME intentionally unset
      })
    ).not.toThrow();
  });

  it('allows boot when WhatsApp gateway username is empty string', () => {
    expect(() =>
      validateWhatsAppProductionConfig({
        NODE_ENV: 'production',
        WHATSAPP_GATEWAY_USERNAME: '',
      })
    ).not.toThrow();
  });

  it('validates gateway config when username is provided', () => {
    expect(() =>
      validateWhatsAppProductionConfig({
        NODE_ENV: 'production',
        WHATSAPP_GATEWAY_USERNAME: 'user',
        // missing password (default URL now valid)
      })
    ).toThrow(
      'WHATSAPP_GATEWAY_USERNAME and WHATSAPP_GATEWAY_PASSWORD are required for WhatsApp gateway requests'
    );
    expect(() =>
      validateWhatsAppProductionConfig({
        NODE_ENV: 'production',
        WHATSAPP_GATEWAY_USERNAME: 'user',
        WHATSAPP_GATEWAY_URL: 'https://wa.example.com',
        // missing password
      })
    ).toThrow(
      'WHATSAPP_GATEWAY_USERNAME and WHATSAPP_GATEWAY_PASSWORD are required for WhatsApp gateway requests'
    );
    expect(() =>
      validateWhatsAppProductionConfig({
        NODE_ENV: 'production',
        WHATSAPP_GATEWAY_USERNAME: 'user',
        WHATSAPP_GATEWAY_URL: 'https://wa.example.com',
        WHATSAPP_GATEWAY_PASSWORD: 'password',
      })
    ).not.toThrow();
  });

  it('requires webhook URL and secret to be paired', () => {
    expect(() =>
      validateWhatsAppProductionConfig({
        NODE_ENV: 'production',
        WHATSAPP_WEBHOOK_URL: 'https://api.example.com',
      })
    ).toThrow('WHATSAPP_WEBHOOK_URL and WHATSAPP_WEBHOOK_SECRET must be configured together');
    expect(() =>
      validateWhatsAppProductionConfig({
        NODE_ENV: 'production',
        WHATSAPP_WEBHOOK_SECRET: 'a'.repeat(32),
      })
    ).toThrow('WHATSAPP_WEBHOOK_URL and WHATSAPP_WEBHOOK_SECRET must be configured together');
  });

  it('rejects non-HTTPS webhook URL in production', () => {
    expect(() =>
      validateWhatsAppProductionConfig({
        NODE_ENV: 'production',
        WHATSAPP_WEBHOOK_URL: 'http://api.example.com',
        WHATSAPP_WEBHOOK_SECRET: 'a'.repeat(32),
      })
    ).toThrow('production requires https');
  });

  it('rejects webhook URL with path/query/hash or embedded credentials', () => {
    expect(() =>
      validateWhatsAppProductionConfig({
        NODE_ENV: 'production',
        WHATSAPP_WEBHOOK_URL: 'https://api.example.com/webhook',
        WHATSAPP_WEBHOOK_SECRET: 'a'.repeat(32),
      })
    ).toThrow('WHATSAPP_WEBHOOK_URL must be an origin');
    expect(() =>
      validateWhatsAppProductionConfig({
        NODE_ENV: 'production',
        WHATSAPP_WEBHOOK_URL: 'https://user:pass@api.example.com',
        WHATSAPP_WEBHOOK_SECRET: 'a'.repeat(32),
      })
    ).toThrow('WHATSAPP_WEBHOOK_URL must be an origin');
  });

  it('accepts valid webhook config', () => {
    expect(() =>
      validateWhatsAppProductionConfig({
        NODE_ENV: 'production',
        WHATSAPP_WEBHOOK_URL: 'https://api.example.com',
        WHATSAPP_WEBHOOK_SECRET: 'a'.repeat(32),
      })
    ).not.toThrow();
  });
});
