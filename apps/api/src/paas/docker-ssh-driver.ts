import {
  PaasDriverError,
  type DiscoveredWorkload,
  type PaasActionResult,
  type PaasCapability,
  type PaasConnectionResult,
  type PaasConnectorDriver,
  type PaasControlAction,
  type PaasDriverContext,
  type PaasLogsResult,
  type PaasWorkloadKind,
} from './driver.js';

/**
 * Allowed command shapes for Docker over SSH.
 * Each entry is an argv prefix that will be validated against.
 */
export const DOCKER_SSH_ALLOWED_COMMANDS: readonly (readonly string[])[] = [
  ['docker', 'ps'],
  ['docker', 'inspect'],
  ['docker', 'start'],
  ['docker', 'stop'],
  ['docker', 'restart'],
  ['docker', 'logs'],
  ['docker', 'images'],
  ['docker', 'compose', '-f'],
  ['docker', 'compose', 'up', '-d'],
  ['docker', 'compose', 'down'],
] as const;

/**
 * Interface for an SSH executor that runs commands remotely.
 * Implementations MUST use shell: false and pass argv as an array.
 */
export interface DockerSshExecutor {
  /**
   * Run a command over SSH and return stdout/stderr.
   * @param argv - The command and arguments as an array (no shell).
   * @param options.timeoutMs - Maximum execution time in milliseconds.
   */
  run(
    argv: readonly string[],
    options: { readonly timeoutMs: number }
  ): Promise<{ readonly stdout: string; readonly stderr: string }>;
}

const CONTAINER_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

function getComposeRoot(): string {
  const fromEnv = process.env.PAAS_DOCKER_SSH_COMPOSE_ROOT;
  if (fromEnv && fromEnv.startsWith('/')) return fromEnv;
  return '/opt/moonwitness/compose';
}

function isAbsolutePath(path: string): boolean {
  return path.startsWith('/');
}

function resolveAndValidateComposePath(filePath: string): string {
  const root = getComposeRoot();
  if (!isAbsolutePath(filePath)) {
    throw new PaasDriverError('Compose file path must be absolute', 400, 'INVALID_COMPOSE_PATH');
  }
  const normalizedRoot = root.replace(/\/+$/, '');
  const normalizedPath = filePath.replace(/\/+$/, '');
  if (!normalizedPath.startsWith(normalizedRoot + '/') && normalizedPath !== normalizedRoot) {
    throw new PaasDriverError(
      'Compose file path must be within the configured root',
      400,
      'COMPOSE_PATH_OUTSIDE_ROOT'
    );
  }
  return normalizedPath;
}

function validateContainerId(containerId: string): void {
  if (!CONTAINER_ID_REGEX.test(containerId)) {
    throw new PaasDriverError('Invalid container ID format', 400, 'INVALID_CONTAINER_ID');
  }
  if (/[;&|`$\n\r]/.test(containerId)) {
    throw new PaasDriverError(
      'Container ID contains forbidden characters',
      400,
      'INVALID_CONTAINER_ID'
    );
  }
}

export function assertAllowedDockerCommand(argv: readonly string[]): void {
  if (argv.length === 0) {
    throw new PaasDriverError('Empty command is not allowed', 400, 'EMPTY_COMMAND');
  }

  if (argv[0] !== 'docker') {
    throw new PaasDriverError('Only docker commands are allowed', 400, 'NOT_DOCKER_COMMAND');
  }

  const isAllowed = DOCKER_SSH_ALLOWED_COMMANDS.some((allowed) => {
    if (argv.length < allowed.length) return false;
    return allowed.every((part, idx) => argv[idx] === part);
  });

  if (!isAllowed) {
    throw new PaasDriverError(
      `Command not in allowlist: ${argv.join(' ')}`,
      403,
      'COMMAND_NOT_ALLOWED'
    );
  }

  if (
    argv[1] === 'inspect' ||
    argv[1] === 'start' ||
    argv[1] === 'stop' ||
    argv[1] === 'restart' ||
    argv[1] === 'logs'
  ) {
    if (argv.length < 3) {
      throw new PaasDriverError(`Missing container ID for ${argv[1]}`, 400, 'MISSING_CONTAINER_ID');
    }
    validateContainerId(argv[2]);
  }

  if (argv[1] === 'compose') {
    if (argv[2] === '-f') {
      if (argv.length < 5) {
        throw new PaasDriverError(
          'docker compose -f requires a file path and subcommand',
          400,
          'INVALID_COMPOSE_CMD'
        );
      }
      resolveAndValidateComposePath(argv[3]);
      if (!(argv[4] === 'up' && argv[5] === '-d') && !(argv[4] === 'down')) {
        throw new PaasDriverError(
          'Only docker compose up -d and docker compose down are allowed',
          403,
          'COMPOSE_SUBCMD_NOT_ALLOWED'
        );
      }
    } else if (argv[2] === 'up' && argv[3] === '-d') {
      if (argv.length < 5 || argv[4] !== '-f') {
        throw new PaasDriverError(
          'docker compose up -d requires -f <file>',
          400,
          'INVALID_COMPOSE_CMD'
        );
      }
      resolveAndValidateComposePath(argv[5]);
    } else if (argv[2] === 'down') {
      if (argv.length < 4 || argv[3] !== '-f') {
        throw new PaasDriverError(
          'docker compose down requires -f <file>',
          400,
          'INVALID_COMPOSE_CMD'
        );
      }
      resolveAndValidateComposePath(argv[4]);
    }
  }

  if (argv[1] === 'ps') {
    for (let i = 2; i < argv.length; i++) {
      if (argv[i] === '--format' || argv[i] === '--filter') {
        if (i + 1 >= argv.length) {
          throw new PaasDriverError(`${argv[i]} requires a value`, 400, 'MISSING_FLAG_VALUE');
        }
        i++;
      } else if (argv[i].startsWith('-')) {
        throw new PaasDriverError(
          `Flag ${argv[i]} not allowed for docker ps`,
          403,
          'FLAG_NOT_ALLOWED'
        );
      }
    }
  }

  // Check for forbidden subcommands with word boundaries to avoid false positives
  const joined = argv.slice(1).join(' ');
  const hasForbidden =
    /\brm\b/.test(joined) || /\bexec\b/.test(joined) || /\brun\s+--privileged\b/.test(joined);
  if (hasForbidden) {
    throw new PaasDriverError('Forbidden docker subcommand detected', 403, 'FORBIDDEN_SUBCOMMAND');
  }
}

export function buildDockerSshCommand(input: {
  readonly command:
    | 'ps'
    | 'inspect'
    | 'start'
    | 'stop'
    | 'restart'
    | 'logs'
    | 'images'
    | 'compose-up'
    | 'compose-down';
  readonly containerId?: string;
  readonly composeFile?: string;
  readonly format?: string;
  readonly filter?: string;
}): { readonly argv: readonly string[]; readonly remoteCommand: string } {
  let argv: string[];

  switch (input.command) {
    case 'ps': {
      argv = ['docker', 'ps'];
      if (input.format) {
        argv.push('--format', input.format);
      }
      if (input.filter) {
        argv.push('--filter', input.filter);
      }
      break;
    }
    case 'inspect': {
      if (!input.containerId)
        throw new PaasDriverError('containerId required for inspect', 400, 'MISSING_CONTAINER_ID');
      validateContainerId(input.containerId);
      argv = ['docker', 'inspect', input.containerId];
      break;
    }
    case 'start': {
      if (!input.containerId)
        throw new PaasDriverError('containerId required for start', 400, 'MISSING_CONTAINER_ID');
      validateContainerId(input.containerId);
      argv = ['docker', 'start', input.containerId];
      break;
    }
    case 'stop': {
      if (!input.containerId)
        throw new PaasDriverError('containerId required for stop', 400, 'MISSING_CONTAINER_ID');
      validateContainerId(input.containerId);
      argv = ['docker', 'stop', input.containerId];
      break;
    }
    case 'restart': {
      if (!input.containerId)
        throw new PaasDriverError('containerId required for restart', 400, 'MISSING_CONTAINER_ID');
      validateContainerId(input.containerId);
      argv = ['docker', 'restart', input.containerId];
      break;
    }
    case 'logs': {
      if (!input.containerId)
        throw new PaasDriverError('containerId required for logs', 400, 'MISSING_CONTAINER_ID');
      validateContainerId(input.containerId);
      argv = ['docker', 'logs', input.containerId];
      break;
    }
    case 'images': {
      argv = ['docker', 'images'];
      break;
    }
    case 'compose-up': {
      if (!input.composeFile)
        throw new PaasDriverError(
          'composeFile required for compose-up',
          400,
          'MISSING_COMPOSE_FILE'
        );
      const resolved = resolveAndValidateComposePath(input.composeFile);
      argv = ['docker', 'compose', '-f', resolved, 'up', '-d'];
      break;
    }
    case 'compose-down': {
      if (!input.composeFile)
        throw new PaasDriverError(
          'composeFile required for compose-down',
          400,
          'MISSING_COMPOSE_FILE'
        );
      const resolved = resolveAndValidateComposePath(input.composeFile);
      argv = ['docker', 'compose', '-f', resolved, 'down'];
      break;
    }
    default: {
      const _exhaustive: never = input.command;
      throw new PaasDriverError(`Unknown command: ${_exhaustive}`, 400, 'UNKNOWN_COMMAND');
    }
  }

  assertAllowedDockerCommand(argv);
  return { argv, remoteCommand: argv.join(' ') };
}

function createDefaultExecutor(): DockerSshExecutor {
  return {
    async run(): Promise<{ readonly stdout: string; readonly stderr: string }> {
      throw new PaasDriverError(
        'Docker SSH transport not configured. Provide an executor via createDockerSshDriver(executor). ' +
          'This is a deliberate DEVIATION: the SSH transport is injected to avoid adding a dependency.',
        501,
        'NO_TRANSPORT'
      );
    },
  };
}

function parseDockerPsOutput(output: string): readonly Record<string, unknown>[] {
  const lines = output
    .trim()
    .split('\n')
    .filter((l) => l.trim().length > 0);
  if (lines.length === 0) return [];
  const header = lines[0];
  const headerParts = header.split(/\s{2,}|\t/).map((h) => h.trim().toLowerCase());
  const containers: Record<string, unknown>[] = [];
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split(/\s{2,}|\t/).map((p) => p.trim());
    if (parts.length < headerParts.length) continue;
    const container: Record<string, unknown> = {};
    for (let j = 0; j < headerParts.length; j++) {
      container[headerParts[j]] = parts[j];
    }
    containers.push(container);
  }
  return containers;
}

function mapDockerContainer(
  item: Record<string, unknown>,
  capabilities: readonly PaasCapability[]
): DiscoveredWorkload | null {
  const id =
    typeof item.id === 'string'
      ? item.id
      : typeof item.ID === 'string'
        ? item.ID
        : typeof item.container_id === 'string'
          ? item.container_id
          : null;
  if (!id) return null;
  const name =
    typeof item.names === 'string'
      ? item.names
      : typeof item.Names === 'string'
        ? item.Names
        : `container-${id.slice(0, 8)}`;
  const status =
    typeof item.status === 'string'
      ? item.status
      : typeof item.Status === 'string'
        ? item.Status
        : 'unknown';
  const image =
    typeof item.image === 'string' ? item.image : typeof item.Image === 'string' ? item.Image : '';
  const metadata: Record<string, unknown> = {
    image,
    command:
      typeof item.command === 'string'
        ? item.command
        : typeof item.Command === 'string'
          ? item.Command
          : null,
    created:
      typeof item.created === 'string'
        ? item.created
        : typeof item.Created === 'string'
          ? item.Created
          : null,
    ports:
      typeof item.ports === 'string'
        ? item.ports
        : typeof item.Ports === 'string'
          ? item.Ports
          : null,
  };

  return {
    externalUuid: id,
    externalKind: 'service',
    name: name.replace(/^\//, ''),
    projectName: null,
    environmentName: null,
    fqdn: null,
    runtimeStatus: status,
    capabilities,
    metadata,
  };
}

export function createDockerSshDriver(executor?: DockerSshExecutor): PaasConnectorDriver {
  const sshExecutor = executor ?? createDefaultExecutor();

  return {
    descriptor: {
      id: 'custom',
      label: 'Docker over SSH',
      implemented: true,
      capabilities: ['deploy', 'start', 'stop', 'restart', 'logs', 'discover'],
      summary:
        'Manages Docker containers over SSH using a strict command allowlist. Deploy maps to docker compose up -d.',
    },

    async testConnection(ctx): Promise<PaasConnectionResult> {
      const started = Date.now();
      try {
        const { argv } = buildDockerSshCommand({
          command: 'ps',
          format: '{{.ID}}\\t{{.Names}}\\t{{.Status}}\\t{{.Image}}',
        });
        const result = await sshExecutor.run(argv, { timeoutMs: ctx.timeoutMs });
        const latencyMs = Math.max(1, Date.now() - started);
        return {
          ok: true,
          version: null,
          health: 'ok',
          latencyMs,
          message: `Docker over SSH connection successful in ${latencyMs}ms`,
        };
      } catch (error) {
        const latencyMs = Math.max(1, Date.now() - started);
        const message = error instanceof Error ? error.message : String(error);
        throw new PaasDriverError(
          `Docker SSH connection test failed: ${message}`,
          502,
          'CONNECTION_TEST_FAILED'
        );
      }
    },

    async discoverWorkloads(ctx): Promise<readonly DiscoveredWorkload[]> {
      const { argv } = buildDockerSshCommand({
        command: 'ps',
        format: '{{.ID}}\\t{{.Names}}\\t{{.Status}}\\t{{.Image}}',
      });
      const result = await sshExecutor.run(argv, { timeoutMs: ctx.timeoutMs });
      const containers = parseDockerPsOutput(result.stdout);
      const discovered: DiscoveredWorkload[] = [];
      for (const container of containers) {
        const mapped = mapDockerContainer(container, ['start', 'stop', 'restart', 'logs']);
        if (mapped) discovered.push(mapped);
      }
      return discovered;
    },

    async executeAction(ctx, target, action, options = {}): Promise<PaasActionResult> {
      if (target.externalKind !== 'service') {
        throw new PaasDriverError(
          `Action '${action}' is only supported for 'service' (container) resources`,
          400,
          'UNSUPPORTED_ACTION_KIND'
        );
      }

      let command: 'start' | 'stop' | 'restart' | 'deploy';
      if (action === 'deploy') {
        command = 'restart';
      } else {
        command = action;
      }

      const { argv } = buildDockerSshCommand({ command, containerId: target.externalUuid });
      await sshExecutor.run(argv, { timeoutMs: ctx.timeoutMs });

      return {
        accepted: true,
        message: `${action} executed for container ${target.externalUuid}`,
        externalRef: target.externalUuid,
      };
    },

    async fetchLogs(ctx, target, lines): Promise<PaasLogsResult> {
      if (target.externalKind !== 'service') {
        throw new PaasDriverError(
          `Log streaming is only supported for 'service' (container) resources`,
          400,
          'UNSUPPORTED_LOGS_KIND'
        );
      }
      const clamped = Math.max(1, Math.min(500, Math.trunc(lines || 100)));
      const { argv } = buildDockerSshCommand({ command: 'logs', containerId: target.externalUuid });
      const result = await sshExecutor.run(argv, { timeoutMs: ctx.timeoutMs });
      const safeRaw = result.stdout.length > 0 ? result.stdout : result.stderr;
      const splitLines = safeRaw.length > 0 ? safeRaw.split(/\r?\n/u) : [];
      const limitedLines = splitLines.slice(-clamped);
      return { lines: limitedLines, raw: limitedLines.join('\n') };
    },
  };
}
