// Kept independent of monitorService, which itself makes RPC requests.
import { AsyncLocalStorage } from 'node:async_hooks';

const latencyBuckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];
export interface FeedSnapshot {
  lastEmittedOffset: number;
  consumerLag: number;
  activeConsumers: number;
  deliveryFailures: number;
  paused: boolean;
}
export const feedMetrics = new Map<string, FeedSnapshot>();
export const endpointMetrics = new Map<
  string,
  { queued: number; inFlight: number; rejected: number; waitMs: number; waits: number }
>();
interface Calls {
  success: number;
  error: number;
  retries: number;
  sum: number;
  buckets: number[];
}
const calls = new Map<string, Map<string, Calls>>();

// Propagate the selected series through nested SDK retries without changing
// provider signatures or using a process-wide "current contract".
const activeCall = new AsyncLocalStorage<Calls>();
export function recordContractRetry(): void {
  const call = activeCall.getStore();
  if (call) call.retries++;
}

export async function measureContractCall<T>(
  contract: string,
  method: string,
  action: () => Promise<T>,
  attempt = 1,
): Promise<T> {
  // Admin-supplied initialization targets can vary. Bound series cardinality.
  if (calls.size >= 128 && !calls.has(contract)) contract = 'other';
  let methods = calls.get(contract);
  if (!methods) calls.set(contract, (methods = new Map()));
  if (methods.size >= 64 && !methods.has(method)) method = 'other';
  let stats = methods.get(method);
  if (!stats)
    methods.set(
      method,
      (stats = { success: 0, error: 0, retries: 0, sum: 0, buckets: latencyBuckets.map(() => 0) }),
    );
  if (attempt > 1) stats.retries++;
  const start = performance.now();
  try {
    const value = await activeCall.run(stats, action);
    stats.success++;
    return value;
  } catch (error) {
    stats.error++;
    throw error;
  } finally {
    const elapsed = (performance.now() - start) / 1000;
    stats.sum += elapsed;
    for (let i = latencyBuckets.length - 1; i >= 0 && elapsed <= latencyBuckets[i]; i--)
      stats.buckets[i]++;
  }
}

export function operationalMetrics(
  labels: (values: Record<string, string | number>) => string,
): string[] {
  const lines: string[] = [];
  function family<T>(
    name: string,
    type: string,
    entries: Map<string, T>,
    key: string,
    read: (item: T) => number,
  ): void {
    lines.push('# TYPE ' + name + ' ' + type);
    for (const [label, item] of entries)
      lines.push(name + labels({ [key]: label }) + ' ' + read(item));
  }
  family(
    'event_feed_last_emitted_offset',
    'gauge',
    feedMetrics,
    'topic',
    (s) => s.lastEmittedOffset,
  );
  family('event_feed_consumer_lag', 'gauge', feedMetrics, 'topic', (s) => s.consumerLag);
  family('event_feed_active_consumers', 'gauge', feedMetrics, 'topic', (s) => s.activeConsumers);
  family(
    'event_feed_delivery_failures_total',
    'counter',
    feedMetrics,
    'topic',
    (s) => s.deliveryFailures,
  );
  family('event_feed_paused', 'gauge', feedMetrics, 'topic', (s) => Number(s.paused));
  family('rpc_queued', 'gauge', endpointMetrics, 'endpoint', (s) => s.queued);
  family('rpc_in_flight', 'gauge', endpointMetrics, 'endpoint', (s) => s.inFlight);
  family('rpc_rejected_total', 'counter', endpointMetrics, 'endpoint', (s) => s.rejected);
  family('rpc_average_wait_seconds', 'gauge', endpointMetrics, 'endpoint', (s) =>
    s.waits ? s.waitMs / s.waits / 1000 : 0,
  );
  const totals = ['# TYPE contract_calls_total counter'];
  const retries = ['# TYPE contract_call_retries_total counter'];
  const duration = ['# TYPE contract_call_duration_seconds histogram'];
  for (const [contract, methods] of calls)
    for (const [method, s] of methods) {
      const pair = { contract, method };
      for (const result of ['success', 'error'] as const)
        totals.push('contract_calls_total' + labels({ ...pair, result }) + ' ' + s[result]);
      retries.push('contract_call_retries_total' + labels(pair) + ' ' + s.retries);
      const count = s.success + s.error;
      latencyBuckets.forEach((le, i) =>
        duration.push(
          'contract_call_duration_seconds_bucket' + labels({ ...pair, le }) + ' ' + s.buckets[i],
        ),
      );
      duration.push(
        'contract_call_duration_seconds_bucket' + labels({ ...pair, le: '+Inf' }) + ' ' + count,
        'contract_call_duration_seconds_count' + labels(pair) + ' ' + count,
        'contract_call_duration_seconds_sum' + labels(pair) + ' ' + s.sum,
      );
    }
  return lines.concat(totals, retries, duration);
}
