export interface JobMetric {
  count: number;
  seconds: number;
}

export const jobMetrics = new Map<string, JobMetric>();
export const cronMetrics = new Map<string, JobMetric>();
export const outboxMetrics = new Map<string, JobMetric>();

function addSample(target: Map<string, JobMetric>, key: string, seconds: number): void {
  const current = target.get(key) ?? { count: 0, seconds: 0 };
  current.count += 1;
  current.seconds += Math.max(0, seconds);
  target.set(key, current);
}

export function recordJobRequest(handler: string, outcome: string, seconds: number): void {
  const safeOutcome = ['completed', 'cancelled', 'retrying', 'failed'].includes(outcome)
    ? outcome
    : 'other';
  addSample(jobMetrics, `${handler}\u0000${safeOutcome}`, seconds);
}

export function recordCronExecution(code: string, outcome: string, seconds: number): void {
  const safeOutcome = ['enqueued', 'disarmed'].includes(outcome) ? outcome : 'other';
  addSample(cronMetrics, `${code}\u0000${safeOutcome}`, seconds);
}

export function recordOutboxDispatch(eventType: string, outcome: string, seconds: number): void {
  const safeOutcome = ['published', 'dead', 'failed'].includes(outcome) ? outcome : 'other';
  addSample(outboxMetrics, `${eventType}\u0000${safeOutcome}`, seconds);
}
