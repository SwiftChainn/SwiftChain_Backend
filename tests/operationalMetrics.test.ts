import { measureContractCall, endpointMetrics } from '../src/services/operationalMetrics';
import metrics from '../src/services/metricsService';
import { RpcLimiter } from '../src/services/providers/rpcLimiter';
import { RpcBusyError } from '../src/services/providers/sorobanRpcClient';
import { EventPoller } from '../src/services/eventPoller';

jest.mock('../src/services/monitorService', () => ({
  getIndexerLagSnapshot: async (): Promise<null> => null,
}));

const budget = { maxInFlight: 1, queueDepth: 1, waitTimeoutMs: 1000 };
function deferred(): { pending: Promise<void>; release: () => void } {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { pending, release };
}

it('preserves results and exceptions, counting each method attempt and cumulative histogram', async () => {
  const error = new Error('timeout');
  await expect(
    measureContractCall('escrow', 'fund', async () => {
      throw error;
    }),
  ).rejects.toBe(error);
  const receipt = { id: 1 };
  await expect(measureContractCall('escrow', 'fund', async () => receipt, 2)).resolves.toBe(
    receipt,
  );
  await measureContractCall('delivery', 'fund', async () => true);
  const text = await metrics.render();
  for (const result of ['success', 'error'])
    expect(text).toContain(
      'contract_calls_total{contract="escrow",method="fund",result="' + result + '"} 1',
    );
  expect(text).toContain('contract_call_retries_total{contract="escrow",method="fund"} 1');
  expect(text).toContain('contract_call_retries_total{contract="delivery",method="fund"} 0');
  expect(text).toContain(
    'contract_call_duration_seconds_bucket{contract="escrow",method="fund",le="+Inf"} 2',
  );
  expect(text).toContain('contract_call_duration_seconds_count{contract="escrow",method="fund"} 2');
});

it('hands permits to queued callers, rejects overflow and releases after errors', async () => {
  const limiter = new RpcLimiter('slow', budget);
  const { pending, release } = deferred();
  const running = limiter.run(() => pending);
  const callback = jest.fn(async () => {
    throw new Error('RPC failed');
  });
  const waiting = limiter.run(callback);
  expect(callback).not.toHaveBeenCalled();
  await expect(limiter.run(callback)).rejects.toMatchObject({
    name: 'RpcBusyError',
    reason: 'saturated',
  });
  const text = await metrics.render();
  for (const metric of ['rpc_in_flight', 'rpc_queued', 'rpc_rejected_total'])
    expect(text).toContain(metric + '{endpoint="slow"} 1');
  release();
  await running;
  await expect(waiting).rejects.toThrow('RPC failed');
  expect(callback).toHaveBeenCalledTimes(1);
  expect(endpointMetrics.get('slow')).toMatchObject({ inFlight: 0, queued: 0, waits: 1 });
  expect(endpointMetrics.get('slow')!.waitMs).toBeGreaterThan(0);
  expect(await metrics.render()).toContain('rpc_average_wait_seconds{endpoint="slow"}');
});

it('removes timed out requests so they never execute after a permit returns', async () => {
  const limiter = new RpcLimiter('deadline', { ...budget, waitTimeoutMs: 10 });
  const { pending, release } = deferred();
  const active = limiter.run(() => pending);
  const callback = jest.fn(async () => true);
  await expect(limiter.run(callback)).rejects.toMatchObject({
    name: 'RpcBusyError',
    reason: 'timeout',
  });
  release();
  await active;
  expect(callback).not.toHaveBeenCalled();
  await expect(limiter.run(callback)).resolves.toBe(true);
});

it('backs off busy poll cycles and keeps the poller scheduled', async () => {
  jest.useFakeTimers();
  const getLatestLedger = jest.fn().mockRejectedValue(new RpcBusyError('rpc_1', 'saturated'));
  const poller = new EventPoller({
    rpc: { getLatestLedger, getEvents: jest.fn() },
    subscriptions: [],
    network: 'testnet',
    contractId: 'escrow',
    intervalMs: 100,
    pageSize: 1,
    isPaused: (): boolean => false,
  });
  try {
    poller.start();
    await jest.advanceTimersByTimeAsync(150);
    expect(getLatestLedger).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(100);
    expect(getLatestLedger).toHaveBeenCalledTimes(2);
    expect(poller.isRunning).toBe(true);
  } finally {
    poller.stop();
    jest.useRealTimers();
  }
});
