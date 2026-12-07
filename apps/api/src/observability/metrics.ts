import type { Knex } from 'knex';
import { cronMetrics, jobMetrics, outboxMetrics } from '@moonwitness/jobs';
import { workflowTransitionMetrics } from '@moonwitness/orm-workflow';

export interface HttpMetric {
  count: number;
  seconds: number;
}

type WhatsAppMetricRow = {
  status?: string;
  event_type?: string;
  total?: string | number;
  oldest?: string | null;
};

type JobDatabaseMetricRow = Record<string, unknown> & {
  handler?: string;
  code?: string;
  event_type?: string;
  resource_model?: string;
  total?: string | number;
  oldest?: string | null;
};

type DurationMetricRow = { count: number; seconds: number };

const httpMetrics = new Map<string, HttpMetric>();
const gatewayMetrics = new Map<string, HttpMetric>();
const pollMetrics = new Map<string, HttpMetric>();
const mediaMetrics = new Map<string, { transfers: number; bytes: number }>();
let gatewayRequestsInFlight = 0;

// === AI Gateway GenAI Semantic Convention Metrics ===
// Label cardinality bounds: max 100 models, 20 providers, 10 companies per label set
const MAX_MODELS = 100;
const MAX_PROVIDERS = 20;
const MAX_COMPANIES = 10;

const modelCache = new Map<string, string>(); // provider:model -> sanitized
const providerCache = new Map<string, string>(); // provider -> sanitized
const companyCache = new Map<string, string>(); // companyId -> sanitized

function sanitizeLabel(value: string, maxLen = 63): string {
  return value.replaceAll(/[^a-zA-Z0-9_:.-]/g, '_').slice(0, maxLen);
}

function getOrCacheLabel(cache: Map<string, string>, key: string, maxSize: number): string {
  if (!cache.has(key)) {
    if (cache.size >= maxSize) return 'other';
    const sanitized = sanitizeLabel(key);
    cache.set(key, sanitized);
  }
  return cache.get(key)!;
}

interface AiGatewayMetricsState {
  requestsTotal: Map<string, number>;
  requestDuration: Map<string, HttpMetric>;
  tokensTotal: Map<string, number>;
  quotaUtilization: Map<string, number>;
  breakerState: Map<string, number>;
}

const aiGatewayMetrics = new Map<number, AiGatewayMetricsState>();

function getCompanyMetrics(companyId: number): AiGatewayMetricsState {
  if (!aiGatewayMetrics.has(companyId)) {
    aiGatewayMetrics.set(companyId, {
      requestsTotal: new Map(),
      requestDuration: new Map(),
      tokensTotal: new Map(),
      quotaUtilization: new Map(),
      breakerState: new Map(),
    });
  }
  return aiGatewayMetrics.get(companyId)!;
}

export function recordAiGatewayRequest(
  companyId: number,
  provider: string,
  model: string,
  outcome: string
) {
  const state = getCompanyMetrics(companyId);
  const p = getOrCacheLabel(providerCache, provider, MAX_PROVIDERS);
  const m = getOrCacheLabel(modelCache, `${provider}:${model}`, MAX_MODELS);
  const c = getOrCacheLabel(companyCache, String(companyId), MAX_COMPANIES);
  const key = `${c}|${p}|${m}|${outcome}`;
  const current = state.requestsTotal.get(key) ?? 0;
  state.requestsTotal.set(key, current + 1);
}

export function recordAiGatewayRequestDuration(
  companyId: number,
  provider: string,
  model: string,
  seconds: number
) {
  const state = getCompanyMetrics(companyId);
  const p = getOrCacheLabel(providerCache, provider, MAX_PROVIDERS);
  const m = getOrCacheLabel(modelCache, `${provider}:${model}`, MAX_MODELS);
  const c = getOrCacheLabel(companyCache, String(companyId), MAX_COMPANIES);
  const key = `${c}|${p}|${m}`;
  addDurationSample(state.requestDuration, key, seconds);
}

export function recordAiGatewayTokens(
  companyId: number,
  provider: string,
  model: string,
  type: 'input' | 'output',
  count: number
) {
  if (count <= 0) return;
  const state = getCompanyMetrics(companyId);
  const p = getOrCacheLabel(providerCache, provider, MAX_PROVIDERS);
  const m = getOrCacheLabel(modelCache, `${provider}:${model}`, MAX_MODELS);
  const c = getOrCacheLabel(companyCache, String(companyId), MAX_COMPANIES);
  const key = `${c}|${p}|${m}|${type}`;
  const current = state.tokensTotal.get(key) ?? 0;
  state.tokensTotal.set(key, current + count);
}

export function recordAiGatewayQuotaUtilization(companyId: number, ratio: number) {
  const state = getCompanyMetrics(companyId);
  const c = getOrCacheLabel(companyCache, String(companyId), MAX_COMPANIES);
  state.quotaUtilization.set(c, Math.max(0, Math.min(1, ratio)));
}

export function recordAiGatewayBreakerState(
  provider: string,
  state: 'closed' | 'open' | 'half_open'
) {
  const p = getOrCacheLabel(providerCache, provider, MAX_PROVIDERS);
  const stateMap = new Map<string, number>([
    ['closed', 0],
    ['open', 1],
    ['half_open', 2],
  ]);
  const numeric = stateMap.get(state) ?? 0;
  // Store globally (not per-company)
  const globalKey = `global|${p}|breaker`;
  const globalState = getCompanyMetrics(0); // use companyId 0 for global
  globalState.breakerState.set(globalKey, numeric);
}

function appendAiGatewayMetrics(lines: string[]): void {
  lines.push(
    '# HELP gateway_requests_total Total number of AI gateway requests by company, provider, model, outcome.',
    '# TYPE gateway_requests_total counter'
  );
  for (const [companyId, state] of aiGatewayMetrics) {
    for (const [key, count] of state.requestsTotal) {
      const [c, p, m, outcome] = key.split('|');
      lines.push(
        `gateway_requests_total{company="${c}",provider="${p}",model="${m}",outcome="${outcome}"} ${count}`
      );
    }
    lines.push(
      '# HELP gateway_request_duration_seconds_sum AI gateway request duration sum by company, provider, model.',
      '# TYPE gateway_request_duration_seconds_sum counter'
    );
    for (const [key, metric] of state.requestDuration) {
      const [c, p, m] = key.split('|');
      lines.push(
        `gateway_request_duration_seconds_sum{company="${c}",provider="${p}",model="${m}"} ${metric.seconds}`
      );
    }
    lines.push(
      '# HELP gateway_request_duration_seconds_count AI gateway request duration count by company, provider, model.',
      '# TYPE gateway_request_duration_seconds_count counter'
    );
    for (const [key, metric] of state.requestDuration) {
      const [c, p, m] = key.split('|');
      lines.push(
        `gateway_request_duration_seconds_count{company="${c}",provider="${p}",model="${m}"} ${metric.count}`
      );
    }
    lines.push(
      '# HELP gateway_tokens_total Total tokens processed by AI gateway by company, provider, model, type (input|output).',
      '# TYPE gateway_tokens_total counter'
    );
    for (const [key, count] of state.tokensTotal) {
      const [c, p, m, type] = key.split('|');
      lines.push(
        `gateway_tokens_total{company="${c}",provider="${p}",model="${m}",type="${type}"} ${count}`
      );
    }
    lines.push(
      '# HELP gateway_quota_utilization Current quota utilization ratio (0-1) by company.',
      '# TYPE gateway_quota_utilization gauge'
    );
    for (const [c, ratio] of state.quotaUtilization) {
      lines.push(`gateway_quota_utilization{company="${c}"} ${ratio}`);
    }
  }
  // Breaker state (global, not per-company)
  const globalState = aiGatewayMetrics.get(0);
  if (globalState) {
    lines.push(
      '# HELP gateway_breaker_state Circuit breaker state by provider (0=closed,1=open,2=half_open).',
      '# TYPE gateway_breaker_state gauge'
    );
    for (const [key, state] of globalState.breakerState) {
      const [_, p, _type] = key.split('|');
      lines.push(`gateway_breaker_state{provider="${p}"} ${state}`);
    }
  }
}

export async function readJobDatabaseMetrics(db: Knex): Promise<string[]> {
  try {
    const lines: string[] = [];
    // Job queue gauges
    const queued = await db<JobDatabaseMetricRow>('jobs')
      .where({ status: 'queued' })
      .select('handler')
      .count({ total: 'id' })
      .groupBy('handler');
    const running = await db<JobDatabaseMetricRow>('jobs')
      .where({ status: 'running' })
      .select('handler')
      .count({ total: 'id' })
      .groupBy('handler');
    const dead = await db<JobDatabaseMetricRow>('jobs')
      .where({ status: 'dead' })
      .select('handler')
      .count({ total: 'id' })
      .groupBy('handler');
    lines.push(
      '# HELP moonwitness_jobs_queued_total Number of queued jobs by handler.',
      '# TYPE moonwitness_jobs_queued_total gauge'
    );
    for (const row of queued) {
      lines.push(
        `moonwitness_jobs_queued_total{handler="${escapeLabel(String(row.handler))}"} ${Number(row.total)}`
      );
    }
    lines.push(
      '# HELP moonwitness_jobs_running_total Number of running jobs by handler.',
      '# TYPE moonwitness_jobs_running_total gauge'
    );
    for (const row of running) {
      lines.push(
        `moonwitness_jobs_running_total{handler="${escapeLabel(String(row.handler))}"} ${Number(row.total)}`
      );
    }
    lines.push(
      '# HELP moonwitness_jobs_dead_total Number of dead jobs by handler.',
      '# TYPE moonwitness_jobs_dead_total gauge'
    );
    for (const row of dead) {
      lines.push(
        `moonwitness_jobs_dead_total{handler="${escapeLabel(String(row.handler))}"} ${Number(row.total)}`
      );
    }
    // Cron gauges
    const due = await db<JobDatabaseMetricRow>('crons')
      .where({ enabled: true, active: true })
      .where('next_run_at', '<=', new Date().toISOString())
      .select('code')
      .count({ total: 'id' })
      .groupBy('code');
    const enabled = await db<JobDatabaseMetricRow>('crons')
      .where({ enabled: true, active: true })
      .select('code')
      .count({ total: 'id' })
      .groupBy('code');
    lines.push(
      '# HELP moonwitness_crons_due_total Number of due crons by definition.',
      '# TYPE moonwitness_crons_due_total gauge'
    );
    for (const row of due) {
      lines.push(
        `moonwitness_crons_due_total{code="${escapeLabel(String(row.code))}"} ${Number(row.total)}`
      );
    }
    lines.push(
      '# HELP moonwitness_crons_enabled_total Number of enabled crons by definition.',
      '# TYPE moonwitness_crons_enabled_total gauge'
    );
    for (const row of enabled) {
      lines.push(
        `moonwitness_crons_enabled_total{code="${escapeLabel(String(row.code))}"} ${Number(row.total)}`
      );
    }
    // Outbox gauges
    const pending = await db<JobDatabaseMetricRow>('outbox_events')
      .whereIn('status', ['pending', 'processing'])
      .select('event_type')
      .count({ total: 'id' })
      .groupBy('event_type');
    const deadOutbox = await db<JobDatabaseMetricRow>('outbox_events')
      .where({ status: 'dead' })
      .select('event_type')
      .count({ total: 'id' })
      .groupBy('event_type');
    const oldest = await db<JobDatabaseMetricRow>('outbox_events')
      .whereIn('status', ['pending', 'processing'])
      .select('event_type')
      .min({ oldest: 'created_at' })
      .groupBy('event_type');
    lines.push(
      '# HELP moonwitness_outbox_pending_total Number of pending outbox events by type.',
      '# TYPE moonwitness_outbox_pending_total gauge'
    );
    for (const row of pending) {
      lines.push(
        `moonwitness_outbox_pending_total{event_type="${escapeLabel(String(row.event_type))}"} ${Number(row.total)}`
      );
    }
    lines.push(
      '# HELP moonwitness_outbox_dead_total Number of dead outbox events by type.',
      '# TYPE moonwitness_outbox_dead_total gauge'
    );
    for (const row of deadOutbox) {
      lines.push(
        `moonwitness_outbox_dead_total{event_type="${escapeLabel(String(row.event_type))}"} ${Number(row.total)}`
      );
    }
    lines.push(
      '# HELP moonwitness_outbox_oldest_pending_seconds Age of oldest pending outbox event by type.',
      '# TYPE moonwitness_outbox_oldest_pending_seconds gauge'
    );
    for (const row of oldest) {
      const ageSeconds = row.oldest
        ? Math.max(0, (Date.now() - new Date(String(row.oldest)).getTime()) / 1000)
        : 0;
      lines.push(
        `moonwitness_outbox_oldest_pending_seconds{event_type="${escapeLabel(String(row.event_type))}"} ${Number.isFinite(ageSeconds) ? ageSeconds : 0}`
      );
    }
    // Workflow gauges
    const active = await db<JobDatabaseMetricRow>('workflow_instances')
      .where({ status: 'active' })
      .select('resource_model')
      .count({ total: 'id' })
      .groupBy('resource_model');
    const completed = await db<JobDatabaseMetricRow>('workflow_instances')
      .whereIn('status', ['completed', 'rejected'])
      .select('resource_model')
      .count({ total: 'id' })
      .groupBy('resource_model');
    lines.push(
      '# HELP moonwitness_workflow_instances_active_total Number of active workflow instances by definition.',
      '# TYPE moonwitness_workflow_instances_active_total gauge'
    );
    for (const row of active) {
      lines.push(
        `moonwitness_workflow_instances_active_total{resource_model="${escapeLabel(String(row.resource_model))}"} ${Number(row.total)}`
      );
    }
    lines.push(
      '# HELP moonwitness_workflow_instances_completed_total Number of completed workflow instances by definition.',
      '# TYPE moonwitness_workflow_instances_completed_total gauge'
    );
    for (const row of completed) {
      lines.push(
        `moonwitness_workflow_instances_completed_total{resource_model="${escapeLabel(String(row.resource_model))}"} ${Number(row.total)}`
      );
    }
    return lines;
  } catch {
    return [
      '# HELP moonwitness_job_database_metrics_available Whether job database metrics were read.',
      '# TYPE moonwitness_job_database_metrics_available gauge',
      'moonwitness_job_database_metrics_available 0',
    ];
  }
}

function escapeLabel(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n');
}

export function recordHttpRequest(method: string, route: string, status: number, seconds: number) {
  const key = [method, route, String(status)].join('\u0000');
  const current = httpMetrics.get(key) ?? { count: 0, seconds: 0 };
  current.count += 1;
  current.seconds += seconds;
  httpMetrics.set(key, current);
}

function addDurationSample(target: Map<string, HttpMetric>, key: string, seconds: number) {
  const current = target.get(key) ?? { count: 0, seconds: 0 };
  current.count += 1;
  current.seconds += Math.max(0, seconds);
  target.set(key, current);
}

export function startWhatsAppGatewayRequest(): () => void {
  gatewayRequestsInFlight += 1;
  return () => {
    gatewayRequestsInFlight = Math.max(0, gatewayRequestsInFlight - 1);
  };
}

export function recordWhatsAppGatewayRequest(
  method: string,
  route: string,
  outcome: string,
  seconds: number
) {
  const safeMethod = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase())
    ? method.toUpperCase()
    : 'OTHER';
  const path = route.split(/[?#]/u, 1)[0] || '/';
  const parts = path.split('/').filter(Boolean);
  const normalizedRoute =
    parts[0] === 'devices' &&
    parts.length >= 3 &&
    ['status', 'login', 'logout', 'webhook'].includes(parts[2] ?? '')
      ? `/devices/${parts[2]}`
      : parts[0] === 'chat' && ['archive', 'pin'].includes(parts.at(-1) ?? '')
        ? `/chat/${parts.at(-1)}`
        : parts[0] === 'message' &&
            ['download', 'read', 'forward', 'reaction', 'edit', 'revoke'].includes(
              parts.at(-1) ?? ''
            )
          ? `/message/${parts.at(-1)}`
          : path;
  const safeRoute = [
    '/health',
    '/app/info',
    '/devices',
    '/devices/status',
    '/devices/login',
    '/devices/logout',
    '/devices/webhook',
    '/chats',
    '/chat/archive',
    '/chat/pin',
    '/message/download',
    '/message/read',
    '/message/forward',
    '/message/reaction',
    '/message/edit',
    '/message/revoke',
    '/group/info',
    '/group/participants',
    '/user/info',
    '/user/avatar',
    '/user/check',
    '/send/text',
    '/send/image',
    '/send/video',
    '/send/audio',
    '/send/file',
    '/send/status',
  ].includes(normalizedRoute)
    ? normalizedRoute
    : '/other';
  const safeOutcome = /^2[0-9]{2}$/u.test(outcome)
    ? '2xx'
    : /^4[0-9]{2}$/u.test(outcome)
      ? '4xx'
      : /^5[0-9]{2}$/u.test(outcome)
        ? '5xx'
        : ['timeout', 'circuit_open', 'busy', 'network_error'].includes(outcome)
          ? outcome
          : 'other';
  addDurationSample(gatewayMetrics, [safeMethod, safeRoute, safeOutcome].join('\u0000'), seconds);
}

export function recordWhatsAppPoll(route: string, seconds: number) {
  const safeRoute = [
    '/whatsapp/account',
    '/whatsapp/conversations',
    '/whatsapp/conversations/:id/messages',
  ].includes(route)
    ? route
    : '/other';
  addDurationSample(pollMetrics, safeRoute, seconds);
}

export function recordWhatsAppMediaTransfer(direction: 'inbound' | 'outbound', bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return;
  const current = mediaMetrics.get(direction) ?? { transfers: 0, bytes: 0 };
  current.transfers += 1;
  current.bytes += bytes;
  mediaMetrics.set(direction, current);
}

function appendDurationMetrics(
  lines: string[],
  prefix: string,
  metrics: Map<string, HttpMetric>,
  labels: (key: string) => string
) {
  lines.push(
    `# HELP ${prefix}_seconds_sum Total observed duration in seconds.`,
    `# TYPE ${prefix}_seconds_sum counter`
  );
  for (const [key, metric] of metrics)
    lines.push(`${prefix}_seconds_sum{${labels(key)}} ${metric.seconds}`);
  lines.push(
    `# HELP ${prefix}_seconds_count Number of duration observations.`,
    `# TYPE ${prefix}_seconds_count counter`
  );
  for (const [key, metric] of metrics)
    lines.push(`${prefix}_seconds_count{${labels(key)}} ${metric.count}`);
}

export async function readWhatsAppDatabaseMetrics(db: Knex): Promise<string[]> {
  try {
    const eventTypes = ['whatsapp.message.send', 'whatsapp.status.publish'];
    const [accountRows, queueRows, retryRows, oldestRows] = (await Promise.all([
      db('whatsapp_accounts').select('status').count({ total: 'id' }).groupBy('status'),
      db('outbox_events')
        .whereIn('event_type', eventTypes)
        .select('event_type', 'status')
        .count({ total: 'id' })
        .groupBy('event_type', 'status'),
      db('outbox_events')
        .whereIn('event_type', eventTypes)
        .where('attempts', '>', 1)
        .select('event_type')
        .count({ total: 'id' })
        .groupBy('event_type'),
      db('outbox_events')
        .whereIn('event_type', eventTypes)
        .whereIn('status', ['pending', 'processing'])
        .select('event_type')
        .min({ oldest: 'created_at' })
        .groupBy('event_type'),
    ])) as unknown as [
      WhatsAppMetricRow[],
      WhatsAppMetricRow[],
      WhatsAppMetricRow[],
      WhatsAppMetricRow[],
    ];
    const lines = [
      '# HELP moonwitness_whatsapp_database_metrics_available Whether WhatsApp database metrics were read.',
      '# TYPE moonwitness_whatsapp_database_metrics_available gauge',
      'moonwitness_whatsapp_database_metrics_available 1',
      '# HELP moonwitness_whatsapp_accounts Number of WhatsApp accounts by connection state.',
      '# TYPE moonwitness_whatsapp_accounts gauge',
    ];
    const accountStates = [
      'disconnected',
      'connecting',
      'qr',
      'qr_expired',
      'connected',
      'reconnecting',
      'error',
    ];
    for (const state of accountStates) {
      const row = accountRows.find((item) => item.status === state);
      lines.push(`moonwitness_whatsapp_accounts{status="${state}"} ${Number(row?.total ?? 0)}`);
    }
    lines.push(
      '# HELP moonwitness_whatsapp_outbox_events WhatsApp outbox events by type and state.',
      '# TYPE moonwitness_whatsapp_outbox_events gauge'
    );
    for (const kind of ['message', 'status']) {
      const eventType = kind === 'message' ? 'whatsapp.message.send' : 'whatsapp.status.publish';
      for (const state of ['pending', 'processing', 'published', 'dead']) {
        const row = queueRows.find(
          (item) => item.event_type === eventType && item.status === state
        );
        lines.push(
          `moonwitness_whatsapp_outbox_events{kind="${kind}",status="${state}"} ${Number(row?.total ?? 0)}`
        );
      }
      const retries = retryRows.find((item) => item.event_type === eventType);
      lines.push(
        `moonwitness_whatsapp_outbox_retried_events{kind="${kind}"} ${Number(retries?.total ?? 0)}`
      );
      const oldest = oldestRows.find((item) => item.event_type === eventType)?.oldest;
      const ageSeconds = oldest
        ? Math.max(0, (Date.now() - new Date(String(oldest)).getTime()) / 1000)
        : 0;
      lines.push(
        `moonwitness_whatsapp_outbox_oldest_active_seconds{kind="${kind}"} ${Number.isFinite(ageSeconds) ? ageSeconds : 0}`
      );
    }
    return lines;
  } catch {
    return [
      '# HELP moonwitness_whatsapp_database_metrics_available Whether database metrics were read.',
      '# TYPE moonwitness_whatsapp_database_metrics_available gauge',
      'moonwitness_whatsapp_database_metrics_available 0',
    ];
  }
}

export function renderMetrics(
  uptimeSeconds: number,
  whatsappDatabaseMetrics: string[] = []
): string {
  const lines = [
    '# HELP moonwitness_http_requests_total Completed HTTP requests.',
    '# TYPE moonwitness_http_requests_total counter',
  ];
  for (const [key, metric] of httpMetrics) {
    const [method, route, status] = key.split('\u0000');
    const labels = `method="${escapeLabel(method ?? '')}",route="${escapeLabel(route ?? '')}",status="${escapeLabel(status ?? '')}"`;
    lines.push(`moonwitness_http_requests_total{${labels}} ${metric.count}`);
  }
  lines.push(
    '# HELP moonwitness_http_request_duration_seconds_sum Total HTTP request duration.',
    '# TYPE moonwitness_http_request_duration_seconds_sum counter'
  );
  for (const [key, metric] of httpMetrics) {
    const [method, route, status] = key.split('\u0000');
    const labels = `method="${escapeLabel(method ?? '')}",route="${escapeLabel(route ?? '')}",status="${escapeLabel(status ?? '')}"`;
    lines.push(`moonwitness_http_request_duration_seconds_sum{${labels}} ${metric.seconds}`);
  }
  lines.push(
    '# HELP moonwitness_http_request_duration_seconds_count Completed request duration observations.',
    '# TYPE moonwitness_http_request_duration_seconds_count counter'
  );
  for (const [key, metric] of httpMetrics) {
    const [method, route, status] = key.split('\u0000');
    const labels = `method="${escapeLabel(method ?? '')}",route="${escapeLabel(route ?? '')}",status="${escapeLabel(status ?? '')}"`;
    lines.push(`moonwitness_http_request_duration_seconds_count{${labels}} ${metric.count}`);
  }
  lines.push(
    '# HELP moonwitness_process_uptime_seconds Process uptime.',
    '# TYPE moonwitness_process_uptime_seconds gauge',
    `moonwitness_process_uptime_seconds ${uptimeSeconds}`
  );
  appendDurationMetrics(
    lines,
    'moonwitness_whatsapp_gateway_request_duration',
    gatewayMetrics,
    (key) => {
      const [method, route, outcome] = key.split('\u0000');
      return `method="${method}",route="${escapeLabel(route ?? '/other')}",outcome="${outcome}"`;
    }
  );
  lines.push(
    '# HELP moonwitness_whatsapp_gateway_requests_in_flight Current GoWA REST requests.',
    '# TYPE moonwitness_whatsapp_gateway_requests_in_flight gauge',
    `moonwitness_whatsapp_gateway_requests_in_flight ${gatewayRequestsInFlight}`,
    '# HELP moonwitness_whatsapp_webhook_configured Whether GoWA inbound callbacks have both URL and HMAC secret configured.',
    '# TYPE moonwitness_whatsapp_webhook_configured gauge',
    `moonwitness_whatsapp_webhook_configured ${process.env.WHATSAPP_WEBHOOK_URL && process.env.WHATSAPP_WEBHOOK_SECRET ? 1 : 0}`
  );
  appendDurationMetrics(
    lines,
    'moonwitness_whatsapp_poll_duration',
    pollMetrics,
    (route) => `route="${escapeLabel(route)}"`
  );
  lines.push(
    '# HELP moonwitness_whatsapp_media_transfers_total Number of media files accepted or cached by the API.',
    '# TYPE moonwitness_whatsapp_media_transfers_total counter',
    '# HELP moonwitness_whatsapp_media_bytes_total Total bytes in WhatsApp media transfers.',
    '# TYPE moonwitness_whatsapp_media_bytes_total counter'
  );
  for (const direction of ['inbound', 'outbound']) {
    const metric = mediaMetrics.get(direction) ?? { transfers: 0, bytes: 0 };
    lines.push(
      `moonwitness_whatsapp_media_transfers_total{direction="${direction}"} ${metric.transfers}`
    );
    lines.push(`moonwitness_whatsapp_media_bytes_total{direction="${direction}"} ${metric.bytes}`);
  }
  lines.push(...whatsappDatabaseMetrics);
  appendDurationMetrics(
    lines,
    'moonwitness_job_duration',
    jobMetrics as Map<string, DurationMetricRow>,
    (key) => {
      const [handler, outcome] = key.split('\u0000');
      return `handler="${escapeLabel(handler ?? '')}",outcome="${escapeLabel(outcome ?? '')}"`;
    }
  );
  appendDurationMetrics(
    lines,
    'moonwitness_cron_duration',
    cronMetrics as Map<string, DurationMetricRow>,
    (key) => {
      const [code, outcome] = key.split('\u0000');
      return `code="${escapeLabel(code ?? '')}",outcome="${escapeLabel(outcome ?? '')}"`;
    }
  );
  appendDurationMetrics(
    lines,
    'moonwitness_outbox_duration',
    outboxMetrics as Map<string, DurationMetricRow>,
    (key) => {
      const [eventType, outcome] = key.split('\u0000');
      return `event_type="${escapeLabel(eventType ?? '')}",outcome="${escapeLabel(outcome ?? '')}"`;
    }
  );
  appendDurationMetrics(
    lines,
    'moonwitness_workflow_transition_duration',
    workflowTransitionMetrics as Map<string, DurationMetricRow>,
    (key) => {
      const [definitionCode, action, fromState, toState] = key.split('\u0000');
      return `definition_code="${escapeLabel(definitionCode ?? '')}",action="${escapeLabel(action ?? '')}",from_state="${escapeLabel(fromState ?? '')}",to_state="${escapeLabel(toState ?? '')}"`;
    }
  );
  appendAiGatewayMetrics(lines);
  return `${lines.join('\n')}\n`;
}

export async function renderMetricsWithJobs(uptimeSeconds: number, db: Knex): Promise<string> {
  const whatsappMetrics = await readWhatsAppDatabaseMetrics(db);
  const jobMetrics = await readJobDatabaseMetrics(db);
  return renderMetrics(uptimeSeconds, [...whatsappMetrics, ...jobMetrics]);
}
