jest.mock('../../../src/models/InvocationLog', () => ({
  __esModule: true,
  default: {
    create: jest.fn(),
    find: jest.fn(),
    countDocuments: jest.fn(),
    deleteMany: jest.fn(),
  },
}));

jest.mock('../../../src/services/adminContractService', () => ({
  adminContractService: {
    deploy: jest.fn(),
    init: jest.fn(),
  },
}));

import InvocationLog from '../../../src/models/InvocationLog';
import { InvocationLogService } from '../../../src/services/invocationLogService';
import { listContractInvocations } from '../../../src/controllers/adminContractController';

describe('InvocationLogService & admin contract-invocations controller (#446)', () => {
  const service = new InvocationLogService();

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('records invocation log entries with method, contractKey, txHash, ledger, status, latency, and callerContext', async () => {
    (InvocationLog.create as jest.Mock).mockResolvedValue({
      _id: 'log-1',
      method: 'release',
      contractKey: 'CESCROW',
      txHash: 'tx-123',
      ledger: 500,
      status: 'succeeded',
      latencyMs: 45,
      callerContext: 'admin-1',
    });

    const created = await service.recordInvocation({
      method: 'release',
      contractKey: 'CESCROW',
      txHash: 'tx-123',
      ledger: 500,
      status: 'succeeded',
      latencyMs: 45,
      callerContext: 'admin-1',
    });

    expect(InvocationLog.create).toHaveBeenCalledWith({
      method: 'release',
      contractKey: 'CESCROW',
      txHash: 'tx-123',
      ledger: 500,
      status: 'succeeded',
      latencyMs: 45,
      callerContext: 'admin-1',
      errorMessage: undefined,
    });
    expect(created.status).toBe('succeeded');
  });

  it('filters by method, contract, status, date range and paginates', async () => {
    const lean = jest.fn().mockResolvedValue([{ _id: 'log-2', method: 'fund' }]);
    const limit = jest.fn().mockReturnValue({ lean });
    const skip = jest.fn().mockReturnValue({ limit });
    const sort = jest.fn().mockReturnValue({ skip });
    (InvocationLog.find as jest.Mock).mockReturnValue({ sort });
    (InvocationLog.countDocuments as jest.Mock).mockResolvedValue(25);

    const from = new Date('2026-12-01T00:00:00Z');
    const to = new Date('2026-12-20T00:00:00Z');
    const result = await service.listInvocations({
      method: 'fund',
      contract: 'CESCROW',
      status: 'succeeded',
      from,
      to,
      page: 2,
      limit: 10,
    });

    expect(InvocationLog.find).toHaveBeenCalledWith({
      method: 'fund',
      contractKey: 'CESCROW',
      status: 'succeeded',
      createdAt: { $gte: from, $lte: to },
    });
    expect(skip).toHaveBeenCalledWith(10);
    expect(limit).toHaveBeenCalledWith(10);
    expect(result.total).toBe(25);
    expect(result.page).toBe(2);
    expect(result.totalPages).toBe(3);
  });

  it('prunes old invocation logs beyond retention window', async () => {
    (InvocationLog.deleteMany as jest.Mock).mockResolvedValue({ deletedCount: 12 });
    const now = new Date('2026-12-20T00:00:00Z');
    const res = await service.pruneOldInvocations(30, now);

    expect(InvocationLog.deleteMany).toHaveBeenCalledWith({
      createdAt: { $lt: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000) },
    });
    expect(res.deletedCount).toBe(12);
  });

  it('controller listContractInvocations returns paginated response', async () => {
    const lean = jest.fn().mockResolvedValue([{ _id: 'log-3', method: 'init' }]);
    const limit = jest.fn().mockReturnValue({ lean });
    const skip = jest.fn().mockReturnValue({ limit });
    const sort = jest.fn().mockReturnValue({ skip });
    (InvocationLog.find as jest.Mock).mockReturnValue({ sort });
    (InvocationLog.countDocuments as jest.Mock).mockResolvedValue(1);

    const req = {
      query: { method: 'init', status: 'succeeded', page: '1', limit: '5' },
    } as never;
    const json = jest.fn();
    const status = jest.fn().mockReturnValue({ json });
    const res = { status } as never;
    const next = jest.fn();

    await listContractInvocations(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({ total: 1, page: 1, limit: 5 }),
      }),
    );
  });
});
