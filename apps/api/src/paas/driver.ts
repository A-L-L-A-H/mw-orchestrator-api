export type PaasDriverId = 'coolify' | 'cloud_agent' | 'dokploy' | 'portainer' | 'custom';
export type PaasWorkloadKind = 'server' | 'project' | 'application' | 'service' | 'database';
export type PaasControlAction = 'deploy' | 'start' | 'stop' | 'restart';
export type PaasCapability = PaasControlAction | 'logs' | 'envs' | 'discover';

export interface PaasDriverContext {
  readonly baseUrl: string;
  readonly credential: string;
  readonly timeoutMs: number;
  readonly fetchImpl: typeof fetch;
}

export interface PaasConnectionResult {
  readonly ok: boolean;
  readonly version: string | null;
  readonly health: string | null;
  readonly latencyMs: number;
  readonly message: string;
}

export interface DiscoveredWorkload {
  readonly externalUuid: string;
  readonly externalKind: PaasWorkloadKind;
  readonly name: string;
  readonly projectName: string | null;
  readonly environmentName: string | null;
  readonly fqdn: string | null;
  readonly runtimeStatus: string;
  readonly capabilities: readonly PaasCapability[];
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface PaasActionResult {
  readonly accepted: boolean;
  readonly message: string;
  readonly externalRef: string | null;
}

export interface PaasLogsResult {
  readonly lines: readonly string[];
  readonly raw: string;
}

export interface PaasEnvSummary {
  readonly uuid: string | null;
  readonly key: string;
  readonly isBuildTime: boolean;
  readonly isPreview: boolean;
  readonly hasValue: boolean;
}

export interface PaasEnvUpsertInput {
  readonly key: string;
  readonly value: string;
  readonly isBuildTime?: boolean;
  readonly isPreview?: boolean;
}

/**
 * Input for provisioning a blueprint-rendered stack on an upstream PaaS.
 * Never carries a credential; credentials travel only in the driver context.
 */
export interface PaasProvisionInput {
  /** Blueprint slug that produced this template, for audit and idempotency. */
  readonly blueprintSlug: string;
  /** Rendered Compose / image template document with placeholders resolved. */
  readonly template: Readonly<Record<string, unknown>>;
  /** Upstream project name receiving the stack. */
  readonly targetProject: string;
  /** Upstream environment name, e.g. production. */
  readonly targetEnvironment: string;
  /** Stack name derived from the blueprint slug when the caller does not override it. */
  readonly name: string;
}

/** Result of a successful upstream blueprint provision. */
export interface PaasProvisionResult {
  readonly accepted: boolean;
  readonly message: string;
  /** Upstream identity of the created resource, when the driver can report it. */
  readonly externalUuid: string | null;
  readonly externalKind: PaasWorkloadKind;
  readonly externalRef: string | null;
}

export interface PaasDriverDescriptor {
  readonly id: PaasDriverId;
  readonly label: string;
  readonly implemented: boolean;
  readonly capabilities: readonly PaasCapability[];
  readonly summary: string;
}

export interface PaasConnectorDriver {
  readonly descriptor: PaasDriverDescriptor;
  testConnection(ctx: PaasDriverContext): Promise<PaasConnectionResult>;
  discoverWorkloads(ctx: PaasDriverContext): Promise<readonly DiscoveredWorkload[]>;
  executeAction(
    ctx: PaasDriverContext,
    target: { readonly externalUuid: string; readonly externalKind: PaasWorkloadKind },
    action: PaasControlAction,
    options?: { readonly force?: boolean }
  ): Promise<PaasActionResult>;
  fetchLogs?(
    ctx: PaasDriverContext,
    target: { readonly externalUuid: string; readonly externalKind: PaasWorkloadKind },
    lines: number
  ): Promise<PaasLogsResult>;
  listEnvs?(
    ctx: PaasDriverContext,
    target: { readonly externalUuid: string; readonly externalKind: PaasWorkloadKind }
  ): Promise<readonly PaasEnvSummary[]>;
  upsertEnv?(
    ctx: PaasDriverContext,
    target: { readonly externalUuid: string; readonly externalKind: PaasWorkloadKind },
    input: PaasEnvUpsertInput
  ): Promise<{ readonly key: string; readonly updated: boolean }>;
  provisionBlueprint?(
    ctx: PaasDriverContext,
    input: PaasProvisionInput
  ): Promise<PaasProvisionResult>;
  /**
   * Compensating delete for a blueprint provision that must be undone.
   *
   * Optional: drivers that cannot safely destroy upstream state omit it, and the orchestrator
   * then records a `failed` job without claiming a rollback it did not perform.
   * Return `true` only when the upstream resource is confirmed gone or already absent.
   */
  rollbackProvision?(
    ctx: PaasDriverContext,
    target: { readonly externalUuid: string; readonly externalKind: PaasWorkloadKind }
  ): Promise<boolean>;
}

export class PaasDriverError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string
  ) {
    super(message);
    this.name = 'PaasDriverError';
  }
}

/**
 * Registry mapping `paas.connector.driver` enum values to concrete adapter drivers.
 */
export class PaasDriverRegistry {
  private readonly drivers = new Map<PaasDriverId, PaasConnectorDriver>();

  register(driver: PaasConnectorDriver): this {
    this.drivers.set(driver.descriptor.id, driver);
    return this;
  }

  get(id: string): PaasConnectorDriver | undefined {
    return this.drivers.get(id as PaasDriverId);
  }

  has(id: string): boolean {
    return this.drivers.has(id as PaasDriverId);
  }

  list(): readonly PaasDriverDescriptor[] {
    return [...this.drivers.values()].map((driver) => driver.descriptor);
  }
}
