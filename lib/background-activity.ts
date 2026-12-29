import type { AgentTaskSnapshot } from './types';

export interface Activity {
  id: string;
  kind: 'shell' | 'agent' | 'session';
  owner: string;
  child?: string;
  label?: string;
  startedAt: number;
  finishedAt?: number;
  status: 'running' | 'done' | 'failed' | 'aborted';
}

export interface ActivityDetail {
  output?: string;
  command?: string;
  exitCode?: number | null;
  step?: AgentTaskSnapshot['activity'];
  waiting?: boolean;
  canStop?: boolean;
}

// Only the small summaries travel on the app stream. Never broadcast output,
// prompts or command lines. Like Tasks, keep a bounded process-local history.
declare global {
  var __piRecentActivity: Map<string, { item: Activity; detail: ActivityDetail }> | undefined;
}

export function recentActivity() {
  return globalThis.__piRecentActivity ??= new Map<string, { item: Activity; detail: ActivityDetail }>();
}

export function finishActivity(item: Activity, status: Exclude<Activity['status'], 'running'>, detail: ActivityDetail) {
  const recent = recentActivity();
  recent.set(item.id, {
    item: { ...item, status, finishedAt: Date.now() },
    detail: { ...detail, command: detail.command?.slice(0, 4096), output: detail.output?.slice(-4096) },
  });
  if (recent.size > 20) recent.delete(recent.keys().next().value!);
}
