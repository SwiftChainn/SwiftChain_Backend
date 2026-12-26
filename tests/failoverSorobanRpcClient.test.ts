import { FailoverSorobanRpcClient } from '../src/services/providers/failoverSorobanRpcClient';
import type { ISorobanRpcClient } from '../src/services/providers/sorobanRpcClient';

const makeClient = (overrides: Partial<Record<keyof ISorobanRpcClient, jest.Mock>> = {}) =>
  ({
    getAccount: jest.fn().mockResolvedValue({ accountId: 'GTEST' }),
    getHealth: jest.fn().mockResolvedValue({ status: 'healthy' }),
    getTransaction: jest.fn().mockResolvedValue({ status: 'NOT_FOUND' }),
    getEvents: jest.fn().mockResolvedValue({ events: [], latestLedger: 1, cursor: '' }),
    getLatestLedger: jest.fn().mockResolvedValue({ sequence: 1 }),
    getNetwork: jest.fn().mockResolvedValue({ passphrase: 'test', protocolVersion: '22' }),
    prepareTransaction: jest.fn().mockResolvedValue({ sequence: 1 }),
    sendTransaction: jest.fn().mockResolvedValue({ status: 'PENDING', hash: 'tx-hash' }),
    ...overrides,
  }) as unknown as ISorobanRpcClient;

describe('FailoverSorobanRpcClient', () => {
  it('uses the healthy primary when endpoints have equal health', async () => {
    const primary = makeClient();
    const secondary = makeClient();
    const client = new FailoverSorobanRpcClient([
      { url: 'https://primary.example', client: primary },
      { url: 'https://secondary.example', client: secondary },
    ]);

    await client.getAccount('GTEST');

    expect(primary.getAccount).toHaveBeenCalledTimes(1);
    expect(secondary.getAccount).not.toHaveBeenCalled();
  });

  it('prefers a faster endpoint after collecting latency samples', async () => {
    const primary = makeClient({
      getAccount: jest.fn().mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 120));
        return { accountId: 'GTEST' };
      }),
    });
    const secondary = makeClient();
    const client = new FailoverSorobanRpcClient([
      { url: 'https://primary.example', client: primary },
      { url: 'https://secondary.example', client: secondary },
    ]);

    await client.getAccount('GTEST');
    await client.getAccount('GTEST');

    expect(primary.getAccount).toHaveBeenCalledTimes(1);
    expect(secondary.getAccount).toHaveBeenCalledTimes(1);
  });

  it('quarantines a failing primary and transparently fails over read requests', async () => {
    const primary = makeClient({
      getAccount: jest.fn().mockRejectedValue(new Error('primary offline')),
    });
    const secondary = makeClient();
    const client = new FailoverSorobanRpcClient([
      { url: 'https://primary.example', client: primary },
      { url: 'https://secondary.example', client: secondary },
    ]);

    await expect(client.getAccount('GTEST')).resolves.toEqual({ accountId: 'GTEST' });
    expect(primary.getAccount).toHaveBeenCalledTimes(1);
    expect(secondary.getAccount).toHaveBeenCalledTimes(1);
  });

  it('probes and re-admits an endpoint after its quarantine expires', async () => {
    let now = 0;
    const primary = makeClient({
      getAccount: jest.fn().mockRejectedValueOnce(new Error('temporary outage')),
    });
    const secondary = makeClient({
      getAccount: jest.fn().mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return { accountId: 'GTEST' };
      }),
    });
    const client = new FailoverSorobanRpcClient(
      [
        { url: 'https://primary.example', client: primary },
        { url: 'https://secondary.example', client: secondary },
      ],
      { quarantineMs: 100, now: () => now },
    );

    await client.getAccount('GTEST');
    now = 101;
    await client.getAccount('GTEST');

    expect(primary.getHealth).toHaveBeenCalledTimes(1);
    expect(primary.getAccount).toHaveBeenCalledTimes(2);
  });

  it('raises a clear error when every available endpoint is down', async () => {
    const primary = makeClient({ getAccount: jest.fn().mockRejectedValue(new Error('offline')) });
    const secondary = makeClient({ getAccount: jest.fn().mockRejectedValue(new Error('offline')) });
    const client = new FailoverSorobanRpcClient([
      { url: 'https://primary.example', client: primary },
      { url: 'https://secondary.example', client: secondary },
    ]);

    await expect(client.getAccount('GTEST')).rejects.toThrow(
      'All available Soroban RPC endpoints failed during getAccount.',
    );
  });

  it('does not retry transaction submission on another endpoint after an ambiguous failure', async () => {
    const primary = makeClient({
      sendTransaction: jest.fn().mockRejectedValue(new Error('request timed out')),
    });
    const secondary = makeClient();
    const client = new FailoverSorobanRpcClient([
      { url: 'https://primary.example', client: primary },
      { url: 'https://secondary.example', client: secondary },
    ]);

    await expect(client.sendTransaction({} as never)).rejects.toThrow(
      'verify the transaction hash before retrying',
    );
    expect(primary.sendTransaction).toHaveBeenCalledTimes(1);
    expect(secondary.sendTransaction).not.toHaveBeenCalled();
  });

  it('orders endpoints by health probe availability and observed latency', async () => {
    const primary = makeClient({
      getHealth: jest.fn().mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return { status: 'healthy' };
      }),
    });
    const secondary = makeClient({
      getHealth: jest.fn().mockResolvedValue({ status: 'healthy' }),
    });
    const client = new FailoverSorobanRpcClient([
      { url: 'https://primary.example', client: primary },
      { url: 'https://secondary.example', client: secondary },
    ]);

    await client.probeAllEndpoints();
    await client.getAccount('GTEST');

    expect(secondary.getAccount).toHaveBeenCalledTimes(1);
    expect(primary.getAccount).not.toHaveBeenCalled();
  });

  it('demotes only after N consecutive probe failures and promotes after cooldown recovery', async () => {
    let now = 1_000;
    const primary = makeClient({
      getHealth: jest
        .fn()
        .mockResolvedValueOnce({ status: 'degraded' })
        .mockResolvedValueOnce({ status: 'degraded' })
        .mockResolvedValue({ status: 'healthy' }),
    });
    const secondary = makeClient();
    const client = new FailoverSorobanRpcClient(
      [
        { url: 'https://primary.example', client: primary },
        { url: 'https://secondary.example', client: secondary },
      ],
      { quarantineMs: 500, demoteAfterFailures: 2, now: () => now },
    );

    // 1st probe failure: not yet quarantined
    await client.probeAllEndpoints();
    expect(client.getEndpointHealthSnapshot().map((e) => e.url)).toEqual([
      'https://secondary.example',
      'https://primary.example',
    ]);

    // 2nd consecutive failure: quarantined until 1500
    await client.probeAllEndpoints();
    expect(client.getEndpointHealthSnapshot().map((e) => e.url)).toEqual([
      'https://secondary.example',
    ]);

    // After cooldown expires, primary recovers and re-enters rotation
    now = 1_600;
    await client.probeAllEndpoints();
    expect(client.getEndpointHealthSnapshot().map((e) => e.url)).toContain(
      'https://primary.example',
    );
  });

  it('falls back to configured order when probes are inconclusive', async () => {
    const e1 = makeClient({ getHealth: jest.fn().mockRejectedValue(new Error('timeout')) });
    const e2 = makeClient({ getHealth: jest.fn().mockRejectedValue(new Error('timeout')) });
    const client = new FailoverSorobanRpcClient(
      [
        { url: 'https://e1.example', client: e1 },
        { url: 'https://e2.example', client: e2 },
      ],
      { demoteAfterFailures: 3 },
    );

    await client.probeAllEndpoints();
    expect(client.getEndpointHealthSnapshot().map((e) => e.url)).toEqual([
      'https://e1.example',
      'https://e2.example',
    ]);
  });
});

it('routes around a saturated primary without quarantining it or sharing permits', async () => {
  let release!: () => void;
  const first = new Promise<void>((resolve) => {
    release = resolve;
  });
  const primary = makeClient({
    getLatestLedger: jest.fn(async () => {
      await first;
      return { sequence: 1 };
    }),
  });
  const secondary = makeClient({ getLatestLedger: jest.fn().mockResolvedValue({ sequence: 2 }) });
  const budget = { maxInFlight: 1, queueDepth: 0, waitTimeoutMs: 100 };
  const pool = new FailoverSorobanRpcClient([
    { url: 'primary', client: primary, budget },
    { url: 'secondary', client: secondary, budget },
  ]);
  const blocked = pool.getLatestLedger();
  await expect(pool.getLatestLedger()).resolves.toMatchObject({ sequence: 2 });
  release();
  await expect(blocked).resolves.toMatchObject({ sequence: 1 });
  expect(primary.getLatestLedger).toHaveBeenCalledTimes(1);
});
