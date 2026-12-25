import { xdr } from '@stellar/stellar-sdk';
import { EventPoller } from '../src/services/eventPoller';
import EventLog from '../src/models/EventLog';
import { IndexerStatus } from '../src/models/IndexerStatus';
import { adminIndexerController } from '../src/controllers/adminIndexerController';
import * as eventPollerModule from '../src/services/eventPoller';
import { Request, Response } from 'express';

describe('Indexer dry-run mode (#438)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('previews matched events without writing EventLog, advancing checkpoint, or calling handlers', async () => {
    const handlerSpy = jest.fn().mockResolvedValue(undefined);
    const eventLogInsertSpy = jest.spyOn(EventLog, 'insertMany').mockResolvedValue([] as never);
    const statusUpdateSpy = jest
      .spyOn(IndexerStatus, 'updateOne')
      .mockResolvedValue({ acknowledged: true } as never);
    jest.spyOn(IndexerStatus, 'findOne').mockReturnValue({
      lean: async () => ({ lastProcessedLedger: 99 }),
    } as never);

    const poller = new EventPoller({
      rpc: {
        getLatestLedger: async () => ({ sequence: 105 }),
        getEvents: async () => ({
          events: [
            {
              id: 'ev-1',
              ledger: 100,
              txHash: 'tx-1',
              topic: [xdr.ScVal.scvSymbol('escrow_funded')],
            } as never,
            {
              id: 'ev-2',
              ledger: 101,
              txHash: 'tx-2',
              topic: [xdr.ScVal.scvSymbol('escrow_funded')],
            } as never,
            {
              id: 'ev-3',
              ledger: 102,
              txHash: 'tx-3',
              topic: [xdr.ScVal.scvSymbol('escrow_funded')],
            } as never,
          ],
        }),
      },
      network: 'testnet',
      contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
      subscriptions: [{ eventType: 'escrow', topic: 'escrow_funded', handle: handlerSpy }],
      intervalMs: 1000,
      pageSize: 10,
    });

    const preview = await poller.dryRunPoll({ maxPreview: 2 });
    expect(preview.dryRun).toBe(true);
    expect(preview.fromLedger).toBe(100);
    expect(preview.toLedger).toBe(105);
    expect(preview.fetched).toBe(3);
    expect(preview.matched).toBe(3);
    expect(preview.truncated).toBe(true);
    expect(preview.events).toHaveLength(2);
    expect(handlerSpy).not.toHaveBeenCalled();
    expect(eventLogInsertSpy).not.toHaveBeenCalled();
    expect(statusUpdateSpy).not.toHaveBeenCalled();
  });

  it('validates ledger range in AdminIndexerController.dryRun', async () => {
    const jsonSpy = jest.fn();
    const statusSpy = jest.fn().mockReturnValue({ json: jsonSpy });
    const res = { status: statusSpy } as unknown as Response;
    const next = jest.fn();

    await adminIndexerController.dryRun(
      { body: { fromLedger: 200, toLedger: 100 } } as Request,
      res,
      next,
    );
    expect(statusSpy).toHaveBeenCalledWith(400);

    const mockPreview = {
      dryRun: true as const,
      fromLedger: 10,
      toLedger: 20,
      fetched: 1,
      matched: 1,
      truncated: false,
      events: [],
    };
    jest.spyOn(eventPollerModule, 'getDryRunPoller').mockReturnValue({
      dryRunPoll: jest.fn().mockResolvedValue(mockPreview),
    } as never);

    const okJson = jest.fn();
    const okStatus = jest.fn().mockReturnValue({ json: okJson });
    await adminIndexerController.dryRun(
      { body: { fromLedger: 10, toLedger: 20 } } as Request,
      { status: okStatus } as unknown as Response,
      next,
    );
    expect(okStatus).toHaveBeenCalledWith(200);
  });
});
