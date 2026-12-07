import { describe, it, expect, beforeEach } from 'vitest';
import {
  PaasDriverId,
  type PaasConnectorDriver,
  type PaasDriverContext,
  type PaasWorkloadKind,
  PaasDriverError,
} from '../src/paas/driver.js';
import { createDefaultPaasDriverRegistry } from '../src/paas/index.js';
import {
  DOCKER_SSH_ALLOWED_COMMANDS,
  assertAllowedDockerCommand,
  buildDockerSshCommand,
  createDockerSshDriver,
} from '../src/paas/docker-ssh-driver.js';

function mockContext(overrides: Partial<PaasDriverContext> = {}): PaasDriverContext {
  return {
    baseUrl: 'https://example.com/api/v1',
    credential: 'test-token',
    timeoutMs: 5000,
    fetchImpl: async () => new Response(JSON.stringify({}), { status: 200 }),
    ...overrides,
  };
}

describe('PaaS Driver Registry', () => {
  it('registers and resolves all five driver IDs', () => {
    const registry = createDefaultPaasDriverRegistry();
    const ids: PaasDriverId[] = ['coolify', 'cloud_agent', 'dokploy', 'portainer', 'custom'];
    for (const id of ids) {
      expect(registry.has(id)).toBe(true);
      const driver = registry.get(id);
      expect(driver).toBeDefined();
      expect(driver?.descriptor.id).toBe(id);
    }
  });

  it('coolify driver has correct descriptor', () => {
    const registry = createDefaultPaasDriverRegistry();
    const driver = registry.get('coolify') as PaasConnectorDriver;
    expect(driver.descriptor.id).toBe('coolify');
    expect(driver.descriptor.label).toBe('Coolify v4');
    expect(driver.descriptor.capabilities).toEqual([
      'deploy',
      'start',
      'stop',
      'restart',
      'logs',
      'envs',
    ]);
  });

  it('dokploy driver has correct descriptor', () => {
    const registry = createDefaultPaasDriverRegistry();
    const driver = registry.get('dokploy') as PaasConnectorDriver;
    expect(driver.descriptor.id).toBe('dokploy');
    expect(driver.descriptor.label).toBe('Dokploy');
    expect(driver.descriptor.capabilities).toEqual([
      'deploy',
      'start',
      'stop',
      'restart',
      'logs',
      'envs',
      'discover',
    ]);
  });

  it('portainer driver has correct descriptor', () => {
    const registry = createDefaultPaasDriverRegistry();
    const driver = registry.get('portainer') as PaasConnectorDriver;
    expect(driver.descriptor.id).toBe('portainer');
    expect(driver.descriptor.label).toBe('Portainer');
    expect(driver.descriptor.capabilities).toEqual([
      'deploy',
      'start',
      'stop',
      'restart',
      'logs',
      'envs',
      'discover',
    ]);
  });

  it('docker_ssh driver has correct descriptor', () => {
    const registry = createDefaultPaasDriverRegistry();
    const driver = registry.get('custom') as PaasConnectorDriver;
    expect(driver.descriptor.id).toBe('custom');
    expect(driver.descriptor.label).toBe('Docker over SSH');
    expect(driver.descriptor.capabilities).toEqual([
      'deploy',
      'start',
      'stop',
      'restart',
      'logs',
      'discover',
    ]);
  });
});

describe('Docker SSH Allowlist', () => {
  beforeEach(() => {
    process.env.PAAS_DOCKER_SSH_COMPOSE_ROOT = '/opt/moonwitness/compose';
  });

  it('ACCEPTS permitted docker ps shapes', () => {
    expect(() => assertAllowedDockerCommand(['docker', 'ps'])).not.toThrow();
    expect(() => assertAllowedDockerCommand(['docker', 'ps', '--format', '{{.ID}}'])).not.toThrow();
    expect(() =>
      assertAllowedDockerCommand(['docker', 'ps', '--filter', 'name=foo'])
    ).not.toThrow();
  });

  it('ACCEPTS permitted docker inspect/start/stop/restart/logs with container ID', () => {
    expect(() => assertAllowedDockerCommand(['docker', 'inspect', 'abc123'])).not.toThrow();
    expect(() => assertAllowedDockerCommand(['docker', 'start', 'abc123'])).not.toThrow();
    expect(() => assertAllowedDockerCommand(['docker', 'stop', 'abc123'])).not.toThrow();
    expect(() => assertAllowedDockerCommand(['docker', 'restart', 'abc123'])).not.toThrow();
    expect(() => assertAllowedDockerCommand(['docker', 'logs', 'abc123'])).not.toThrow();
  });

  it('ACCEPTS permitted docker images', () => {
    expect(() => assertAllowedDockerCommand(['docker', 'images'])).not.toThrow();
  });

  it('ACCEPTS permitted docker compose up -d and down with -f', () => {
    expect(() =>
      assertAllowedDockerCommand([
        'docker',
        'compose',
        '-f',
        '/opt/moonwitness/compose/app.yml',
        'up',
        '-d',
      ])
    ).not.toThrow();
    expect(() =>
      assertAllowedDockerCommand([
        'docker',
        'compose',
        '-f',
        '/opt/moonwitness/compose/app.yml',
        'down',
      ])
    ).not.toThrow();
    expect(() =>
      assertAllowedDockerCommand([
        'docker',
        'compose',
        'up',
        '-d',
        '-f',
        '/opt/moonwitness/compose/app.yml',
      ])
    ).not.toThrow();
    expect(() =>
      assertAllowedDockerCommand([
        'docker',
        'compose',
        'down',
        '-f',
        '/opt/moonwitness/compose/app.yml',
      ])
    ).not.toThrow();
  });

  it('REJECTS rm command', () => {
    expect(() => assertAllowedDockerCommand(['rm', '-rf', '/'])).toThrow(PaasDriverError);
    expect(() => assertAllowedDockerCommand(['docker', 'rm', 'abc123'])).toThrow(PaasDriverError);
  });

  it('REJECTS cat command', () => {
    expect(() => assertAllowedDockerCommand(['cat', '/etc/passwd'])).toThrow(PaasDriverError);
  });

  it('REJECTS docker run --privileged', () => {
    expect(() => assertAllowedDockerCommand(['docker', 'run', '--privileged', 'alpine'])).toThrow(
      PaasDriverError
    );
  });

  it('REJECTS docker exec', () => {
    expect(() => assertAllowedDockerCommand(['docker', 'exec', 'x', 'sh'])).toThrow(
      PaasDriverError
    );
  });

  it('REJECTS injection attempts in docker ps flags', () => {
    expect(() => assertAllowedDockerCommand(['docker', 'ps', '--format', 'x;rm'])).toThrow(
      PaasDriverError
    );
  });

  it('REJECTS container IDs with forbidden characters', () => {
    expect(() => assertAllowedDockerCommand(['docker', 'inspect', 'abc;def'])).toThrow(
      PaasDriverError
    );
    expect(() => assertAllowedDockerCommand(['docker', 'inspect', 'abc|def'])).toThrow(
      PaasDriverError
    );
    expect(() => assertAllowedDockerCommand(['docker', 'inspect', 'abc&&def'])).toThrow(
      PaasDriverError
    );
    expect(() => assertAllowedDockerCommand(['docker', 'inspect', 'abc`def'])).toThrow(
      PaasDriverError
    );
    expect(() => assertAllowedDockerCommand(['docker', 'inspect', 'abc\ndef'])).toThrow(
      PaasDriverError
    );
    expect(() => assertAllowedDockerCommand(['docker', 'inspect', 'abc\rdef'])).toThrow(
      PaasDriverError
    );
  });

  it('REJECTS compose file path outside configured root', () => {
    expect(() =>
      assertAllowedDockerCommand(['docker', 'compose', '-f', '/etc/passwd', 'up', '-d'])
    ).toThrow(PaasDriverError);
    expect(() =>
      assertAllowedDockerCommand([
        'docker',
        'compose',
        '-f',
        '/opt/moonwitness/../etc/passwd',
        'up',
        '-d',
      ])
    ).toThrow(PaasDriverError);
    expect(() =>
      assertAllowedDockerCommand(['docker', 'compose', '-f', 'relative/path.yml', 'up', '-d'])
    ).toThrow(PaasDriverError);
  });
});

describe('Docker SSH buildDockerSshCommand', () => {
  beforeEach(() => {
    process.env.PAAS_DOCKER_SSH_COMPOSE_ROOT = '/opt/moonwitness/compose';
  });

  it('builds ps command with format and filter', () => {
    const { argv } = buildDockerSshCommand({
      command: 'ps',
      format: '{{.ID}}',
      filter: 'name=foo',
    });
    expect(argv).toEqual(['docker', 'ps', '--format', '{{.ID}}', '--filter', 'name=foo']);
  });

  it('builds inspect/start/stop/restart/logs with container ID', () => {
    const { argv: inspect } = buildDockerSshCommand({ command: 'inspect', containerId: 'abc123' });
    expect(inspect).toEqual(['docker', 'inspect', 'abc123']);

    const { argv: start } = buildDockerSshCommand({ command: 'start', containerId: 'abc123' });
    expect(start).toEqual(['docker', 'start', 'abc123']);
  });

  it('builds images command', () => {
    const { argv } = buildDockerSshCommand({ command: 'images' });
    expect(argv).toEqual(['docker', 'images']);
  });

  it('builds compose-up and compose-down with absolute path', () => {
    const { argv: up } = buildDockerSshCommand({
      command: 'compose-up',
      composeFile: '/opt/moonwitness/compose/app.yml',
    });
    expect(up).toEqual(['docker', 'compose', '-f', '/opt/moonwitness/compose/app.yml', 'up', '-d']);

    const { argv: down } = buildDockerSshCommand({
      command: 'compose-down',
      composeFile: '/opt/moonwitness/compose/app.yml',
    });
    expect(down).toEqual(['docker', 'compose', '-f', '/opt/moonwitness/compose/app.yml', 'down']);
  });

  it('throws on relative compose path', () => {
    expect(() =>
      buildDockerSshCommand({ command: 'compose-up', composeFile: 'relative.yml' })
    ).toThrow(PaasDriverError);
  });

  it('throws on path outside root', () => {
    expect(() =>
      buildDockerSshCommand({ command: 'compose-up', composeFile: '/etc/passwd' })
    ).toThrow(PaasDriverError);
  });
});

describe('Portainer credential redaction', () => {
  it('X-API-Key value never appears in error message', async () => {
    const { portainerDriver, redactSensitiveText } =
      await import('../src/paas/portainer-driver.js');
    const ctx = mockContext({
      baseUrl: 'https://portainer.example.com',
      credential: 'ptk_my-secret-api-key-12345',
      fetchImpl: async () => new Response('Unauthorized', { status: 401 }),
    });

    try {
      await portainerDriver.testConnection(ctx);
    } catch (error) {
      if (error instanceof PaasDriverError) {
        expect(error.message).not.toContain('ptk_my-secret-api-key-12345');
        expect(redactSensitiveText(error.message)).not.toContain('ptk_my-secret-api-key-12345');
      }
    }
  });
});

describe('Docker SSH descriptor has no credential', () => {
  it('descriptor output contains no credential', () => {
    const driver = createDockerSshDriver();
    const descriptor = driver.descriptor;
    expect(JSON.stringify(descriptor)).not.toContain('credential');
    expect(JSON.stringify(descriptor)).not.toContain('secret');
    expect(JSON.stringify(descriptor)).not.toContain('password');
    expect(JSON.stringify(descriptor)).not.toContain('token');
  });
});

describe('Dokploy and Portainer drivers have local protected request helpers', () => {
  it('Dokploy driver exports redactSensitiveText', async () => {
    const { redactSensitiveText } = await import('../src/paas/dokploy-driver.js');
    expect(typeof redactSensitiveText).toBe('function');
    expect(redactSensitiveText('Bearer abc123')).toBe('Bearer [REDACTED]');
  });

  it('Portainer driver exports redactSensitiveText', async () => {
    const { redactSensitiveText } = await import('../src/paas/portainer-driver.js');
    expect(typeof redactSensitiveText).toBe('function');
    expect(redactSensitiveText('X-API-Key: secret')).toContain('[REDACTED]');
  });
});
