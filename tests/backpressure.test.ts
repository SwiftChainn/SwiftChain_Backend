import { EventFeedService, EventFeedFrame } from '../src/services/eventFeedService';

describe('Slow-consumer backpressure behavior (#419)', () => {
  function makeService() {
    return new EventFeedService({
      snapshotLoader: {
        async loadPage() {
          return { entities: [], hasMore: false };
        },
      },
      cursorPersister: {
        async saveCursor() {},
      },
    });
  }

  it('triggers backpressure at high-water mark, isolates healthy clients, and recovers cleanly', async () => {
    const service = makeService();
    const fastReceived: string[] = [];
    const slowReceived: string[] = [];

    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let slowPaused = true;

    await service.subscribe('slow-client', {
      topics: ['delivery'],
      maxQueueSize: 5,
      highWaterMark: 3,
      lowWaterMark: 1,
      sender: async (frame: EventFeedFrame) => {
        if (frame.type !== 'live') return;
        if (slowPaused) {
          await slowGate;
        }
        slowReceived.push(frame.event.id);
      },
    });

    await service.subscribe('fast-client', {
      topics: ['delivery'],
      maxQueueSize: 5,
      highWaterMark: 3,
      lowWaterMark: 1,
      sender: (frame: EventFeedFrame) => {
        if (frame.type === 'live') {
          fastReceived.push(frame.event.id);
        }
      },
    });

    // Fire 4 live events while slow-client is blocked on the first one
    const publishes: Promise<void>[] = [];
    for (let i = 1; i <= 4; i += 1) {
      publishes.push(
        service.publish({
          id: `evt-${i}`,
          topic: 'delivery',
          ledgerSequence: 100 + i,
          payload: { i },
          occurredAt: '2026-01-01T00:00:00.000Z',
        }),
      );
      await Promise.resolve();
    }

    // Fast client receives all 4 immediately; slow client is under backpressure
    expect(fastReceived).toEqual(['evt-1', 'evt-2', 'evt-3', 'evt-4']);
    expect(service.isClientPaused('fast-client')).toBe(false);
    expect(service.isClientPaused('slow-client')).toBe(true);
    expect(service.getMetrics().backpressureEvents).toBeGreaterThanOrEqual(1);
    expect(service.getMetrics().pausedClients).toBe(1);

    // Clear slow consumer backlog -> recovers with final event delivered
    slowPaused = false;
    releaseSlow();
    await Promise.all(publishes);

    expect(service.isClientPaused('slow-client')).toBe(false);
    expect(service.getClientQueueLength('slow-client')).toBe(0);
    expect(slowReceived[slowReceived.length - 1]).toBe('evt-4');
    expect(service.getMetrics().recoveredConnections).toBeGreaterThanOrEqual(1);
  });

  it('evicts oldest frames when slow consumer exceeds maxQueueSize and emits droppedFrames metric', async () => {
    const service = makeService();
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let blocked = true;
    const received: string[] = [];

    await service.subscribe('overflow-client', {
      topics: ['escrow'],
      maxQueueSize: 2,
      highWaterMark: 2,
      lowWaterMark: 1,
      sender: async (frame: EventFeedFrame) => {
        if (frame.type !== 'live') return;
        if (blocked) {
          await slowGate;
        }
        received.push(frame.event.id);
      },
    });

    const p1 = service.publish({
      id: 'e1',
      topic: 'escrow',
      ledgerSequence: 1,
      payload: {},
      occurredAt: '2026-01-01T00:00:00.000Z',
    });
    await Promise.resolve();
    const p2 = service.publish({
      id: 'e2',
      topic: 'escrow',
      ledgerSequence: 2,
      payload: {},
      occurredAt: '2026-01-01T00:00:00.000Z',
    });
    const p3 = service.publish({
      id: 'e3',
      topic: 'escrow',
      ledgerSequence: 3,
      payload: {},
      occurredAt: '2026-01-01T00:00:00.000Z',
    });
    const p4 = service.publish({
      id: 'e4',
      topic: 'escrow',
      ledgerSequence: 4,
      payload: {},
      occurredAt: '2026-01-01T00:00:00.000Z',
    });

    expect(service.getMetrics().droppedFrames).toBeGreaterThanOrEqual(1);

    blocked = false;
    releaseSlow();
    await Promise.all([p1, p2, p3, p4]);

    expect(received).toContain('e4');
  });
});
