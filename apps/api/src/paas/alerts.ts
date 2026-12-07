import type { Knex } from 'knex';
import { redactSensitiveText } from './coolify-driver.js';

/**
 * Canonical health classes derived from an upstream runtime status string.
 *
 * Upstream PaaS products report wildly different status strings (`running`,
 * `running:healthy`, `exited:1`, `Paused`, `Deployment failed`), so the class is
 * derived from a substring scan rather than an exact-match table. Unknown strings
 * classify as `unknown` and never trigger a regression alert on their own.
 */
export type PaasStatusClass = 'running' | 'degraded' | 'stopped' | 'failed' | 'unknown';

/** Regressions worth waking an operator for. */
export type PaasRegressionKind = 'degraded' | 'stopped' | 'failed';

/**
 * Classifies an upstream runtime status into a comparable health class.
 *
 * Matching is token-based rather than substring-based on purpose: a naive
 * `includes('up')` marks `upstream-error` as healthy and `includes('healthy')`
 * marks `unhealthy` as healthy. Tokens are the lowercase alphanumeric runs, so
 * `running:healthy`, `exited:1` and `Deployment failed` all split predictably.
 * Comparison order matters: failure is more actionable than degradation.
 */
export function classifyPaasStatus(status: string): PaasStatusClass {
  const tokens = status
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return 'unknown';

  const has = (...candidates: readonly string[]): boolean =>
    tokens.some((token) => candidates.includes(token));

  if (has('fail', 'failed', 'failure', 'error', 'errors', 'crash', 'crashed')) {
    return 'failed';
  }
  if (has('degraded', 'unhealthy', 'restarting', 'restart')) {
    return 'degraded';
  }
  if (has('stop', 'stopped', 'exited', 'exit', 'paused', 'pause', 'dead', 'terminated')) {
    return 'stopped';
  }
  if (has('running', 'healthy', 'started', 'up', 'online', 'active')) {
    return 'running';
  }
  return 'unknown';
}

/** A single observed workload regression. */
export interface PaasRegression {
  readonly connectorId: number;
  readonly connectorCode: string;
  readonly workloadId: number;
  readonly workloadName: string;
  readonly previousStatus: string;
  readonly observedStatus: string;
  readonly kind: PaasRegressionKind;
}

/** Stored status snapshot used to diff against a fresh sync. */
export interface PaasStatusSnapshot {
  readonly id: number;
  readonly externalKind: string;
  readonly externalUuid: string;
  readonly name: string;
  readonly runtimeStatus: string;
}

/** Observed workload from a driver discovery pass. */
export interface PaasObservedWorkload {
  readonly externalUuid: string;
  readonly externalKind: string;
  readonly name: string;
  readonly runtimeStatus: string;
}

/** Stable dedupe key for one workload regression. */
export function regressionKey(regression: PaasRegression): string {
  return `${regression.connectorId}:${regression.workloadId}:${regression.kind}`;
}

/**
 * Compares previously persisted statuses against a fresh discovery pass.
 *
 * Only transitions away from a healthy state are reported: a workload that was
 * already broken before this run must not re-alert on every sync, and a workload
 * that recovers is intentionally silent (recovery is visible on the board).
 */
export function detectPaasRegressions(
  connector: { readonly id: number; readonly code: string },
  previous: readonly PaasStatusSnapshot[],
  observed: readonly PaasObservedWorkload[]
): readonly PaasRegression[] {
  const previousByKey = new Map<string, PaasStatusSnapshot>();
  for (const row of previous) {
    previousByKey.set(`${row.externalKind}:${row.externalUuid}`, row);
  }

  const regressions: PaasRegression[] = [];
  for (const item of observed) {
    const prior = previousByKey.get(`${item.externalKind}:${item.externalUuid}`);
    if (!prior) continue;
    if (classifyPaasStatus(prior.runtimeStatus) !== 'running') continue;
    const observedClass = classifyPaasStatus(item.runtimeStatus);
    if (observedClass !== 'degraded' && observedClass !== 'stopped' && observedClass !== 'failed') {
      continue;
    }
    regressions.push({
      connectorId: connector.id,
      connectorCode: connector.code,
      workloadId: prior.id,
      workloadName: item.name,
      previousStatus: prior.runtimeStatus,
      observedStatus: item.runtimeStatus,
      kind: observedClass,
    });
  }
  return regressions;
}

/** Default per-workload alert cooldown: one hour. */
export const DEFAULT_PAAS_ALERT_COOLDOWN_MS = 60 * 60 * 1_000;

/**
 * Bounded in-memory cooldown gate for regression alerts.
 *
 * Dedupe is keyed by connector/workload/kind so a flapping workload emits at most
 * one alert per cooldown window. The cache is intentionally bounded: a very large
 * fleet must not grow worker memory without limit, and dropping the oldest entry
 * only costs one extra (already-deduplicated upstream) alert.
 */
export class PaasAlertThrottle {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly cooldownMs: number = DEFAULT_PAAS_ALERT_COOLDOWN_MS,
    private readonly maxEntries = 5_000
  ) {}

  /** Returns true when the key may emit now, and records the emission. */
  shouldEmit(key: string, now: number = Date.now()): boolean {
    const last = this.seen.get(key);
    if (last !== undefined && now - last < this.cooldownMs) return false;
    if (this.seen.size >= this.maxEntries) {
      const oldest = this.seen.keys().next();
      if (!oldest.done) this.seen.delete(oldest.value);
    }
    this.seen.set(key, now);
    return true;
  }

  /** Test/ops hook: forget one key or reset the whole window. */
  reset(key?: string): void {
    if (key === undefined) this.seen.clear();
    else this.seen.delete(key);
  }

  get size(): number {
    return this.seen.size;
  }
}

/** Maximum characters persisted or delivered for one alert sentence. */
export const PAAS_ALERT_MAX_CHARS = 500;

/**
 * Builds the single-line operator alert sentence.
 *
 * Every interpolated value is redacted first so a connector or workload name that
 * happens to embed a token (`gowa?token=...`) cannot leak into a notification,
 * an audit row, or a log line.
 */
export function buildPaasAlertSummary(regression: PaasRegression): string {
  const raw =
    `PaaS workload '${regression.workloadName}' on connector '${regression.connectorCode}' ` +
    `regressed from '${regression.previousStatus}' to '${regression.observedStatus}' (${regression.kind}).`;
  return redactSensitiveText(raw).slice(0, PAAS_ALERT_MAX_CHARS);
}

/** Delivers one alert notice. Injected so the job stays testable and egress-free. */
export type PaasAlertDelivery = (notice: PaasAlertNotice) => Promise<void>;

/** Fully-prepared alert payload handed to a delivery implementation. */
export interface PaasAlertNotice {
  readonly key: string;
  readonly summary: string;
  readonly regression: PaasRegression;
  readonly emittedAt: string;
}

/** Result counters returned by {@link dispatchPaasRegressionAlerts}. */
export interface PaasAlertDispatchResult {
  readonly detected: number;
  readonly emitted: number;
  readonly suppressed: number;
}

/**
 * Applies the cooldown gate and hands each surviving notice to the delivery sink.
 *
 * A delivery failure is contained: alerting must never abort a sync pass, because
 * failing the whole job would also stop status reconciliation for other connectors.
 */
export async function dispatchPaasRegressionAlerts(
  regressions: readonly PaasRegression[],
  deps: {
    readonly throttle: PaasAlertThrottle;
    readonly deliver: PaasAlertDelivery;
    readonly now?: () => number;
  }
): Promise<PaasAlertDispatchResult> {
  const nowMs = deps.now ? deps.now() : Date.now();
  const emittedAt = new Date(nowMs).toISOString();
  let emitted = 0;
  let suppressed = 0;

  for (const regression of regressions) {
    const key = regressionKey(regression);
    if (!deps.throttle.shouldEmit(key, nowMs)) {
      suppressed += 1;
      continue;
    }
    const notice: PaasAlertNotice = {
      key,
      summary: buildPaasAlertSummary(regression),
      regression,
      emittedAt,
    };
    try {
      await deps.deliver(notice);
      emitted += 1;
    } catch {
      // Swallow: the caller records connector health separately, and one failed
      // notification transport must not fail the rest of the sync pass.
      suppressed += 1;
    }
  }

  return { detected: regressions.length, emitted, suppressed };
}

/** Template code operators may seed to opt into in-app alerts. Never required. */
export const PAAS_ALERT_NOTIFICATION_TEMPLATE = 'paas.deployment_alert';

/**
 * Builds a delivery sink that writes the alert to the PaaS audit log and, when the
 * operator has seeded the template, enqueues an in-app notification for tenant
 * members of the connector's company.
 *
 * A missing template is a deliberate no-op rather than an error: V1 has no
 * network-capable notification channel, so creating an outbox event for an
 * unseeded template would only produce a dead event.
 */
export function createPaasAlertDelivery(deps: {
  readonly db: Knex;
  readonly enqueueNotification: (
    request: {
      readonly recipientId: number;
      readonly companyId: number;
      readonly templateCode: string;
      readonly actorId?: number;
      readonly resource?: { readonly model: string; readonly id: number };
    },
    transaction: Knex.Transaction
  ) => Promise<number>;
  readonly optionalWhatsApp?: (notice: PaasAlertNotice) => Promise<void>;
}): PaasAlertDelivery {
  return async (notice) => {
    const { db } = deps;
    const connectorId = notice.regression.connectorId;

    const connector = await db('paas_connectors')
      .where({ id: connectorId })
      .first<{ id: number; company_id: number | null }>();
    const companyId =
      connector && connector.company_id !== null ? Number(connector.company_id) : null;

    // A workload can disappear between the discovery pass and alert delivery (a
    // connector re-sync may prune it). The audit row must still be written, so the
    // optional FK is nulled instead of failing the whole notification path.
    const workloadExists = await db('paas_workloads')
      .where({ id: notice.regression.workloadId })
      .first('id');
    const workloadId = workloadExists ? notice.regression.workloadId : null;

    await db('paas_action_logs').insert({
      connector_id: connectorId,
      workload_id: workloadId,
      company_id: companyId,
      command_id: `paas_alert_${notice.key}_${notice.emittedAt}`.slice(0, 200),
      actor_login: 'system#paas-sync',
      action: 'sync',
      outcome: 'failed',
      external_ref: null,
      summary: notice.summary,
      executed_at: notice.emittedAt,
    });

    if (deps.optionalWhatsApp) {
      await deps.optionalWhatsApp(notice).catch(() => undefined);
    }

    if (companyId === null || companyId <= 0) return;

    const template = await db('notification_templates')
      .where({ code: PAAS_ALERT_NOTIFICATION_TEMPLATE })
      .first<{ code: string }>();
    if (!template) return;

    // `company_memberships` has no soft-delete column: every row is a live grant.
    const recipients = await db('company_memberships')
      .where({ company_id: companyId })
      .pluck('user_id');

    for (const recipientId of recipients) {
      const numericRecipient = Number(recipientId);
      if (!Number.isSafeInteger(numericRecipient) || numericRecipient <= 0) continue;
      await db.transaction(async (trx) => {
        await deps.enqueueNotification(
          {
            recipientId: numericRecipient,
            companyId,
            templateCode: PAAS_ALERT_NOTIFICATION_TEMPLATE,
            resource: { model: 'paas.workload', id: notice.regression.workloadId },
          },
          trx
        );
      });
    }
  };
}
