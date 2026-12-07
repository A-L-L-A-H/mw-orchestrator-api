export interface WorkflowTransitionMetric {
  count: number;
  seconds: number;
}

export const workflowTransitionMetrics = new Map<string, WorkflowTransitionMetric>();

export function recordWorkflowTransition(
  definitionCode: string,
  action: string,
  fromState: string,
  toState: string,
  seconds: number
): void {
  const key = [definitionCode, action, fromState, toState].join('\u0000');
  const current = workflowTransitionMetrics.get(key) ?? { count: 0, seconds: 0 };
  current.count += 1;
  current.seconds += Math.max(0, seconds);
  workflowTransitionMetrics.set(key, current);
}
