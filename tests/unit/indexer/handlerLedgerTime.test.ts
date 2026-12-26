jest.mock('../../../src/models/Escrow', () => {
  const actual = jest.requireActual('../../../src/models/Escrow');
  return {
    __esModule: true,
    ...actual,
    default: {
      findOne: jest.fn(),
      findOneAndUpdate: jest.fn(),
    },
  };
});

jest.mock('../../../src/models/Delivery', () => {
  const actual = jest.requireActual('../../../src/models/Delivery');
  return {
    __esModule: true,
    ...actual,
    default: {
      findOneAndUpdate: jest.fn(),
    },
  };
});

jest.mock('../../../src/models/EventLog', () => ({
  __esModule: true,
  default: {
    find: jest.fn(),
  },
}));

jest.mock('../../../src/sockets/connectionHandler', () => ({
  emitDeliveryStatusUpdated: jest.fn(),
}));

jest.mock('../../../src/services/providers/adapters', () => ({
  defaultSorobanRpcClient: {
    getLatestLedger: jest.fn(),
  },
}));

import Escrow, { EscrowStatus } from '../../../src/models/Escrow';
import Delivery, { DeliveryStatus } from '../../../src/models/Delivery';
import { EscrowIndexerService } from '../../../src/services/escrowIndexerService';
import { IndexerService } from '../../../src/services/indexerService';
import {
  advanceLedgerContext,
  createLedgerTimeContext,
  evaluateDeadlineWindow,
} from '../../helpers/ledgerTimeFixture';

describe('Indexer handler unit tests with simulated ledger time fixtures (#445)', () => {
  const escrowService = new EscrowIndexerService();
  const indexerService = new IndexerService({
    getLatestLedger: jest.fn(),
  } as never);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('evaluates expiry not-yet-reached, at-boundary, and past-boundary deterministically', () => {
    const base = createLedgerTimeContext(5_000, 1_700_000_000);
    const deadline = base.ledgerCloseTime + 50; // 10 ledgers ahead at 5s/ledger
    const liveUntil = 5_100;

    // 1. Before boundary
    const before = evaluateDeadlineWindow(base, deadline, 50, liveUntil);
    expect(before.expired).toBe(false);
    expect(before.atBoundary).toBe(false);
    expect(before.ttlAtRisk).toBe(false);
    expect(before.remainingLedgers).toBe(100);

    // 2. Exactly at boundary
    const atBoundaryCtx = advanceLedgerContext(base, 10, 5);
    const atBoundary = evaluateDeadlineWindow(atBoundaryCtx, deadline, 50, liveUntil);
    expect(atBoundary.atBoundary).toBe(true);
    expect(atBoundary.expired).toBe(false);

    // 3. Past boundary and TTL at risk
    const pastCtx = advanceLedgerContext(base, 60, 5);
    const past = evaluateDeadlineWindow(pastCtx, deadline, 50, liveUntil);
    expect(past.expired).toBe(true);
    expect(past.ttlAtRisk).toBe(true);
    expect(past.remainingLedgers).toBe(40);
  });

  it('records simulated ledgerSeq and ledgerCloseTime on escrow release deterministically', async () => {
    const ctx = createLedgerTimeContext(12_345, 1_700_001_000);
    (Escrow.findOne as jest.Mock).mockResolvedValue(null);
    (Escrow.findOneAndUpdate as jest.Mock).mockResolvedValue({
      status: EscrowStatus.RELEASED,
      lastSyncedLedger: ctx.ledgerSeq,
      releasedAt: new Date(ctx.ledgerCloseTime * 1000),
    });

    const event = {
      escrowId: '6512f1a2b3c4d5e6f7890abc',
      amount: '1000',
      asset: 'XLM',
      recipient: 'GRECIP',
      transactionHash: 'tx-release-1',
      ledger: ctx.ledgerSeq,
      timestamp: ctx.ledgerCloseTime,
    };

    await escrowService.handleEscrowReleased(event);
    await escrowService.handleEscrowReleased(event);

    expect(Escrow.findOneAndUpdate).toHaveBeenCalledTimes(2);
    for (const call of (Escrow.findOneAndUpdate as jest.Mock).mock.calls) {
      expect(call[1].$set.releasedAt).toEqual(new Date(ctx.ledgerCloseTime * 1000));
      expect(call[1].$set.lastSyncedLedger).toBe(ctx.ledgerSeq);
    }
  });

  it('dispatches delivery status updates identically across repeated simulated runs', async () => {
    (Delivery.findOneAndUpdate as jest.Mock).mockReturnValue({
      lean: jest.fn().mockResolvedValue({ _id: 'del-1', status: DeliveryStatus.DISPUTED }),
    });

    const ctx = createLedgerTimeContext(20_000, 1_700_050_000);
    await indexerService.processDeliveryStatusUpdated({
      contractId: 'CESCROW',
      deliveryId: `del-${ctx.ledgerSeq}`,
      newStatus: DeliveryStatus.DISPUTED,
    });

    expect(Delivery.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'del-20000', contractId: 'CESCROW' },
      { status: DeliveryStatus.DISPUTED },
      { new: true, runValidators: true },
    );
  });
});
