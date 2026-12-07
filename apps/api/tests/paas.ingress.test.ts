import { describe, it, expect, beforeEach } from 'vitest';
import type { PaasEgressPolicy } from '@moonwitness/orm-paas';
import {
  applyCloudflareIngress,
  buildTunnelCname,
  isCloudflareIngressAllowed,
  redactCloudflareError,
  resetCloudflareIngressCircuit,
  CLOUDFLARE_API_HOST,
  type CloudflareIngressOptions,
} from '../src/paas/cloudflare-ingress.js';

/** Explicit allowlist policy that permits the Cloudflare API host. */
function allowlistedPolicy(): PaasEgressPolicy {
  return {
    egress: 'allowlist',
    allowedHosts: [CLOUDFLARE_API_HOST],
    allowPrivateNetwork: false,
  };
}

/** Fail-closed default: loopback only, no allowlist. */
function restrictedPolicy(): PaasEgressPolicy {
  return { egress: 'loopback', allowedHosts: [], allowPrivateNetwork: false };
}

function baseOptions(overrides: Partial<CloudflareIngressOptions> = {}): CloudflareIngressOptions {
  return {
    zoneName: 'example.com',
    hostname: 'app.example.com',
    tunnelId: '6ff42ae2-765d-4adf-8112-31c55c1551ef',
    token: 'cf-secret-token-value',
    enabled: true,
    ...overrides,
  };
}

/** Records every call so tests can assert zero network I/O on denied paths. */
function spyFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: string[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    return handler(url, init);
  }) as unknown as typeof fetch;
  return { impl, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  resetCloudflareIngressCircuit();
  process.env.PAAS_EGRESS = 'loopback';
  delete process.env.PAAS_ALLOWED_HOSTS;
});

describe('M18.16 / isCloudflareIngressAllowed — enablement + egress gate', () => {
  it('denies when the hook is not explicitly enabled', () => {
    const gate = isCloudflareIngressAllowed(baseOptions({ enabled: false }), allowlistedPolicy());
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toContain('INGRESS_DISABLED');
  });

  it('denies and names the missing allowlist entry when the API host is not permitted', () => {
    const gate = isCloudflareIngressAllowed(baseOptions(), restrictedPolicy());
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toContain('EGRESS_NOT_ALLOWED');
    expect(gate.reason).toContain(CLOUDFLARE_API_HOST);
    expect(gate.reason).toContain('PAAS_ALLOWED_HOSTS');
  });

  it('allows when the hook is enabled AND the API host is allowlisted', () => {
    const gate = isCloudflareIngressAllowed(baseOptions(), allowlistedPolicy());
    expect(gate.allowed).toBe(true);
    expect(gate.reason).toContain('ALLOWED');
  });
});

describe('M18.16 / applyCloudflareIngress — fail-closed network behaviour', () => {
  it('performs ZERO network calls when egress policy denies the hook', async () => {
    const { impl, calls } = spyFetch(() => jsonResponse({ success: true, result: [] }));
    const result = await applyCloudflareIngress(baseOptions(), {
      fetchImpl: impl,
      egressPolicy: restrictedPolicy(),
    });

    expect(result.applied).toBe(false);
    expect(result.reason).toContain('EGRESS_NOT_ALLOWED');
    expect(calls).toHaveLength(0);
  });

  it('performs ZERO network calls when the hook is disabled', async () => {
    const { impl, calls } = spyFetch(() => jsonResponse({ success: true, result: [] }));
    const result = await applyCloudflareIngress(baseOptions({ enabled: false }), {
      fetchImpl: impl,
      egressPolicy: allowlistedPolicy(),
    });

    expect(result.applied).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('calls the expected endpoints and returns the DNS record id when allowed', async () => {
    const { impl, calls } = spyFetch((url) => {
      if (url.includes('/zones?name=')) {
        return jsonResponse({ success: true, result: [{ id: 'zone-1', name: 'example.com' }] });
      }
      if (url.includes('/dns_records?type=CNAME')) {
        return jsonResponse({ success: true, result: [] });
      }
      if (url.includes('/dns_records')) {
        return jsonResponse({ success: true, result: { id: 'dns-record-1' } });
      }
      if (url.includes('/cfd_tunnel/')) {
        return jsonResponse({ success: true, result: {} });
      }
      return jsonResponse({ success: true, result: {} });
    });

    const result = await applyCloudflareIngress(
      baseOptions({ accountId: 'acct-1', serviceUrl: 'http://localhost:3000' }),
      { fetchImpl: impl, egressPolicy: allowlistedPolicy() }
    );

    expect(result.applied).toBe(true);
    expect(result.dnsRecordId).toBe('dns-record-1');
    expect(result.hostname).toBe('app.example.com');
    expect(calls.some((url) => url.includes('/zones?name='))).toBe(true);
    expect(calls.some((url) => url.includes('/dns_records'))).toBe(true);
  });

  it('never leaks the token into the result, thrown error, or a redacted body', async () => {
    const token = 'cf-super-secret-token-abc123';
    const { impl } = spyFetch(
      () =>
        new Response(
          JSON.stringify({ success: false, errors: [{ message: `bad token ${token}` }] }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }
        )
    );

    const result = await applyCloudflareIngress(baseOptions({ token }), {
      fetchImpl: impl,
      egressPolicy: allowlistedPolicy(),
    });

    expect(result.applied).toBe(false);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(token);
    expect(result.reason ?? '').not.toContain(token);
  });
});

describe('M18.16 / buildTunnelCname', () => {
  it('builds the cfargotunnel.com CNAME target', () => {
    expect(buildTunnelCname('abc-123')).toBe('abc-123.cfargotunnel.com');
  });

  it('rejects an invalid tunnel id', () => {
    expect(() => buildTunnelCname('bad id!')).toThrow();
  });
});

describe('M18.16 / redactCloudflareError', () => {
  it('strips the token from an upstream error body', () => {
    const token = 'cf-secret-token-value';
    const redacted = redactCloudflareError(`failed with token=${token} please retry`, token);
    expect(redacted).not.toContain(token);
    expect(redacted).toContain('[REDACTED]');
  });
});
