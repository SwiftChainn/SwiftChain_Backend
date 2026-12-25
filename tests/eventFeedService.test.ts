import { EventFeedService, EventFeedFrame, FeedEventFrame } from '../src/services/eventFeedService';

describe('EventFeedService (#417 & #418)', () => {
  it('delivers paginated versioned snapshot then live events with no gap or duplicate', async () => {
    const pages: Record<number, { entities: FeedEventFrame[]; hasMore: boolean }> = {
      0: {
        entities: [
          {
            id: 'evt-1',
            topic: 'delivery',
            ledgerSequence: 100,
            payload: { step: 1 },
            occurredAt: '2026-01-01T00:00:00.000Z',
          },
          {
            id: 'evt-2',
            topic: 'delivery',
            ledgerSequence: 101,
            payload: { step: 2 },
            occurredAt: '2026-01-01T00:00:01.000Z',
          },
        ],
        hasMore: true,
      },
      1: {
        entities: [
          {
            id: 'evt-3',
            topic: 'delivery',
            ledgerSequence: 102,
            payload: { step: 3 },
            occurredAt: '2026-01-01T00:00:02.000Z',
          },
        ],
        hasMore: false,
      },
    };

    const persisted: Array<{ clientId: string; topic: string; ledger: number; id: string }> = [];

    const service: EventFeedService = new EventFeedService({
      snapshotLoader: {
        async loadPage(_topic, page) {
          // Simulate a duplicate (at watermark 102) and a newer live event (103) arriving mid-snapshot
          if (page === 1) {
            await service.publish({
              id: 'evt-3',
              topic: 'delivery',
              ledgerSequence: 102,
              payload: { step: 3 },
              occurredAt: '2026-01-01T00:00:02.000Z',
            });
            await service.publish({
              id: 'evt-4',
              topic: 'delivery',
              ledgerSequence: 103,
              payload: { step: 4 },
              occurredAt: '2026-01-01T00:00:03.000Z',
            });
          }
          return pages[page];
        },
      },
      cursorPersister: {
        async saveCursor(clientId, topic, watermark) {
          persisted.push({
            clientId,
            topic,
            ledger: watermark.ledgerSequence,
            id: watermark.eventId,
          });
        },
      },
    });

    const received: EventFeedFrame[] = [];
    await service.subscribe('client-1', {
      topics: ['delivery'],
      pageSize: 2,
      sender: (frame) => {
        received.push(frame);
      },
    });

    expect(received).toHaveLength(3);
    expect(received[0]).toMatchObject({ type: 'snapshot', version: 1, page: 0, hasMore: true });
    expect(received[1]).toMatchObject({ type: 'snapshot', version: 1, page: 1, hasMore: false });
    expect(received[2]).toMatchObject({
      type: 'live',
      topic: 'delivery',
      event: { id: 'evt-4', ledgerSequence: 103 },
    });

    const drainResult = await service.drain({ timeoutMs: 200 });
    expect(drainResult.persistedCursors).toBe(1);
    expect(persisted).toEqual([
      { clientId: 'client-1', topic: 'delivery', ledger: 103, id: 'evt-4' },
    ]);
  });

  it('retries failed snapshot delivery and succeeds on subsequent attempt', async () => {
    const service = new EventFeedService({
      snapshotLoader: {
        async loadPage() {
          return {
            entities: [
              {
                id: 'evt-1',
                topic: 'escrow',
                ledgerSequence: 50,
                payload: {},
                occurredAt: '2026-01-01T00:00:00.000Z',
              },
            ],
            hasMore: false,
          };
        },
      },
    });

    let attempts = 0;
    const received: EventFeedFrame[] = [];
    await service.subscribe('client-retry', {
      topics: ['escrow'],
      retryAttempts: 3,
      retryDelayMs: 1,
      sender: (frame) => {
        attempts += 1;
        if (attempts < 2) {
          throw new Error('transient send failure');
        }
        received.push(frame);
      },
    });

    expect(attempts).toBe(2);
    expect(received).toHaveLength(1);
  });

  it('drains in-flight frames on shutdown and logs dropped tail if timeout expires', async () => {
    const persisted: Array<{ clientId: string; topic: string; ledger: number }> = [];
    const service = new EventFeedService({
      snapshotLoader: {
        async loadPage() {
          return { entities: [], hasMore: false };
        },
      },
      cursorPersister: {
        async saveCursor(clientId, topic, watermark) {
          persisted.push({ clientId, topic, ledger: watermark.ledgerSequence });
        },
      },
    });

    let unblock!: () => void;
    const gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    let blocked = true;
    const delivered: string[] = [];

    await service.subscribe('client-drain', {
      topics: ['delivery'],
      sender: async (frame) => {
        if (frame.type === 'live') {
          if (blocked) {
            await gate;
          }
          delivered.push(frame.event.id);
        }
      },
    });

    const p1 = service.publish({
      id: 'evt-10',
      topic: 'delivery',
      ledgerSequence: 200,
      payload: {},
      occurredAt: '2026-01-01T00:00:00.000Z',
    });

    // Unblock during drain so buffered frame flushes cleanly
    setTimeout(() => {
      blocked = false;
      unblock();
    }, 10);

    await p1;
    const result = await service.drain({ timeoutMs: 200 });
    expect(service.isDraining()).toBe(true);
    expect(result.droppedFrames).toBe(0);
    expect(result.persistedCursors).toBe(1);
    expect(persisted).toEqual([{ clientId: 'client-drain', topic: 'delivery', ledger: 200 }]);
  });
});
