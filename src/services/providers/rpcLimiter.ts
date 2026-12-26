import { endpointMetrics } from '../operationalMetrics';
import { RpcBusyError } from './sorobanRpcClient';

export interface RpcBudget {
  maxInFlight: number;
  queueDepth: number;
  waitTimeoutMs: number;
}

export class RpcLimiter {
  private readonly queue = new Set<() => void>();
  private readonly stats = { queued: 0, inFlight: 0, rejected: 0, waitMs: 0, waits: 0 };
  constructor(
    private readonly endpoint: string,
    private readonly budget: RpcBudget,
  ) {
    if (
      !Number.isSafeInteger(budget.maxInFlight) ||
      budget.maxInFlight < 1 ||
      !Number.isSafeInteger(budget.queueDepth) ||
      budget.queueDepth < 0 ||
      !Number.isSafeInteger(budget.waitTimeoutMs) ||
      budget.waitTimeoutMs < 1 ||
      budget.waitTimeoutMs > 2147483647
    )
      throw new RangeError('Invalid RPC budget');
    endpointMetrics.set(endpoint, this.stats);
  }
  get full(): boolean {
    return this.stats.inFlight >= this.budget.maxInFlight;
  }
  async run<T>(action: () => Promise<T>): Promise<T> {
    if (!this.full) this.stats.inFlight++;
    else if (this.queue.size >= this.budget.queueDepth) {
      this.stats.rejected++;
      throw new RpcBusyError(this.endpoint, 'saturated');
    } else {
      await new Promise<void>((resolve, reject) => {
        const start = performance.now();
        const admit = (): void => {
          clearTimeout(timer);
          this.queue.delete(admit);
          this.stats.queued--;
          this.stats.waits++;
          this.stats.waitMs += performance.now() - start;
          resolve();
        };
        const timer = setTimeout(() => {
          this.queue.delete(admit);
          this.stats.queued--;
          this.stats.rejected++;
          reject(new RpcBusyError(this.endpoint, 'timeout'));
        }, this.budget.waitTimeoutMs);
        this.queue.add(admit);
        this.stats.queued++;
      });
    }
    try {
      return await action();
    } finally {
      // Hand the permit directly to the oldest waiter before new arrivals can take it.
      const next = this.queue.values().next().value;
      if (next) next();
      else this.stats.inFlight--;
    }
  }
}
