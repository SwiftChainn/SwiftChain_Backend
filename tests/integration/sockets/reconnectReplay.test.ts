/**
 * Reconnect replay integration tests (#405).
 *
 * Proves that a client which drops off the socket at an arbitrary point and
 * resumes from its last cursor recovers exactly the delivery events it missed:
 * in order, with no duplicates and no gaps, ending in the same state as a
 * client that never disconnected.
 *
 * What is real:
 *   - MongoDB (in-memory server) holding the `DeliveryEvent` log.
 *   - DeliveryService status transitions, which append each milestone and
 *     sign the live broadcast's cursor.
 *   - The `replay_request` socket handler, ReplayService and the repository.
 *
 * What is stubbed:
 *   - Notification / webhook / proof-of-delivery fan-out (external side
 *     effects that are irrelevant to ordering).
 *   - The Socket.IO room transport: `emitDeliveryStatusUpdated` is routed to
 *     whichever harness clients are currently "connected", which is what lets
 *     the tests cut a client off between any two events.
 */
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

jest.mock('../../../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));
jest.mock('../../../src/services/notificationService', () => ({
  notificationService: { notifyDeliveryTransition: jest.fn() },
}));
jest.mock('../../../src/services/webhookService', () => ({
  webhookService: { dispatchDeliveryEvent: jest.fn() },
}));
jest.mock('../../../src/services/proofOfDeliveryService', () => ({
  proofOfDeliveryService: { assertProofOfDeliveryExists: jest.fn() },
}));
jest.mock('../../../src/sockets/connectionHandler', () => ({
  emitDeliveryStatusUpdated: jest.fn(),
}));

import env from '../../../src/config/env';
import Delivery, { DeliveryStatus, IDelivery } from '../../../src/models/Delivery';
import DeliveryEvent, { DeliveryMilestone } from '../../../src/models/DeliveryEvent';
import User from '../../../src/models/User';
import { deliveryRepository } from '../../../src/repositories/DeliveryRepository';
import { deliveryEventRepository } from '../../../src/repositories/DeliveryEventRepository';
import { deliveryService } from '../../../src/services/delivery.service';
import { emitDeliveryStatusUpdated } from '../../../src/sockets/connectionHandler';
import { deliveryRoom } from '../../../src/sockets/location.service';
import { ReplayService, replayService } from '../../../src/sockets/replay.service';
import { registerReplayHandler } from '../../../src/sockets/replayHandler';
import {
  DeliveryStatusUpdatedPayload,
  ReplayBatchPayload,
  ReplayErrorPayload,
  TypedSocket,
} from '../../../src/sockets/socket.types';
import { encodeReplayCursor } from '../../../src/utils/replayCursor';

// ─── Event stream driven through the real state machine ──────────────────────

/** Statuses a delivery walks through after creation; each step is one event. */
const LIFECYCLE: readonly DeliveryStatus[] = [
  DeliveryStatus.FUNDED,
  DeliveryStatus.ASSIGNED,
  DeliveryStatus.IN_PROGRESS,
  DeliveryStatus.COMPLETED,
];

/** `created` plus one event per lifecycle step. */
const STREAM_LENGTH = LIFECYCLE.length + 1;

/**
 * One persisted delivery whose milestones are published on demand, so a test
 * can interleave disconnects between any two events.
 */
class DeliveryStream {
  private published = 0;

  private constructor(
    readonly deliveryId: string,
    private readonly delivery: IDelivery,
    private readonly ownerId: string,
  ) {}

  static async open(ownerId: string): Promise<DeliveryStream> {
    const delivery = await deliveryRepository.create({
      trackingNumber: `TRK-${new Types.ObjectId().toHexString()}`,
      userId: ownerId,
      customer: { name: 'Replay Customer', phone: '+2348000000000' },
      pickup: { address: '12 Marina Road, Lagos' },
      dropoff: { address: '4 Admiralty Way, Lekki' },
      package: { description: 'Documents', weight: 1 },
      deliveryFee: 2500,
    });
    return new DeliveryStream(String(delivery._id), delivery, ownerId);
  }

  get count(): number {
    return this.published;
  }

  async publish(events = 1): Promise<void> {
    for (let i = 0; i < events; i += 1) {
      if (this.published >= STREAM_LENGTH) {
        throw new Error(`Stream exhausted after ${STREAM_LENGTH} events`);
      }

      if (this.published === 0) {
        // Exactly what DeliveryService.create raises once its insert commits.
        await deliveryService.emitMilestone(
          this.delivery,
          { name: DeliveryMilestone.CREATED, fromStatus: null },
          { type: 'system' },
        );
      } else {
        await deliveryService.updateStatus(this.deliveryId, LIFECYCLE[this.published - 1], {
          type: 'user',
          id: this.ownerId,
        });
      }
      this.published += 1;
    }
  }
}

// ─── Socket harness ──────────────────────────────────────────────────────────

type ReplayResponse =
  | { event: 'replay_batch'; payload: ReplayBatchPayload }
  | { event: 'replay_error'; payload: ReplayErrorPayload };

type SocketHandler = (payload: unknown) => Promise<void> | void;

interface ClientConnection {
  outbox: ReplayResponse[];
  handlers: Map<string, SocketHandler>;
}

/**
 * A server-side socket for one client connection, with the replay handler
 * registered and `rooms` reflecting the delivery rooms it has (re)joined.
 */
function openConnection(
  userId: string | undefined,
  joinedDeliveryIds: string[],
  service?: ReplayService,
): ClientConnection {
  const outbox: ReplayResponse[] = [];
  const handlers = new Map<string, SocketHandler>();
  const socketId = `socket-${new Types.ObjectId().toHexString()}`;

  const socket = {
    id: socketId,
    data: { userId, connectedAt: Date.now() },
    rooms: new Set<string>([socketId, ...joinedDeliveryIds.map(deliveryRoom)]),
    on: (event: string, handler: SocketHandler): void => {
      handlers.set(event, handler);
    },
    emit: (event: string, payload: unknown): boolean => {
      outbox.push({ event, payload } as ReplayResponse);
      return true;
    },
  } as unknown as TypedSocket;

  registerReplayHandler(socket, service);
  return { outbox, handlers };
}

/** Send one `replay_request` and return the single response it produced. */
async function sendReplayRequest(
  connection: ClientConnection,
  payload: unknown,
): Promise<ReplayResponse> {
  const handler = connection.handlers.get('replay_request');
  if (!handler) throw new Error('replay_request handler was not registered');

  const before = connection.outbox.length;
  await handler(payload);
  expect(connection.outbox).toHaveLength(before + 1);
  return connection.outbox[connection.outbox.length - 1];
}

function expectRejection(response: ReplayResponse): ReplayErrorPayload {
  expect(response.event).toBe('replay_error');
  return response.payload as ReplayErrorPayload;
}

/** Clients currently joined to each delivery room. */
const liveSubscribers = new Map<string, Set<ReconnectingClient>>();

function broadcastLive(deliveryId: string, payload: DeliveryStatusUpdatedPayload): void {
  liveSubscribers.get(deliveryId)?.forEach((client) => client.receiveLive(payload));
}

/**
 * A client following one delivery that implements the documented reconnect
 * protocol: re-join the room first (so nothing published during catch-up is
 * lost), replay from the last cursor until `hasMore` is false, then merge any
 * live events that arrived meanwhile by `seq`.
 */
class ReconnectingClient {
  /** Every event applied to local state, in application order. */
  readonly applied: DeliveryStatusUpdatedPayload[] = [];
  /** Events received through `replay_batch`, one entry per reconnect. */
  readonly replayCycles: DeliveryStatusUpdatedPayload[][] = [];
  /** Live events that raced a replay in progress. */
  liveDuringReplay = 0;

  private cursor?: string;
  private replaying = false;
  private buffered: DeliveryStatusUpdatedPayload[] = [];

  constructor(
    private readonly userId: string,
    private readonly deliveryId: string,
    private readonly service?: ReplayService,
  ) {}

  get lastCursor(): string | undefined {
    return this.cursor;
  }

  /** Initial connection: join the room and receive events live. */
  connect(): void {
    openConnection(this.userId, [this.deliveryId], this.service);
    this.subscribe();
  }

  disconnect(): void {
    liveSubscribers.get(this.deliveryId)?.delete(this);
    this.buffered = [];
  }

  async reconnect(
    options: { limit?: number; betweenPages?: (pagesSoFar: number) => Promise<void> } = {},
  ): Promise<ReplayBatchPayload[]> {
    const connection = openConnection(this.userId, [this.deliveryId], this.service);
    this.replaying = true;
    this.subscribe();

    const pages: ReplayBatchPayload[] = [];
    const replayed: DeliveryStatusUpdatedPayload[] = [];
    let cursor = this.cursor;

    try {
      do {
        const response = await sendReplayRequest(connection, {
          deliveryId: this.deliveryId,
          cursor,
          limit: options.limit,
        });
        if (response.event !== 'replay_batch') {
          throw new Error(`Replay refused: ${response.payload.code}`);
        }

        const batch = response.payload;
        pages.push(batch);
        batch.events.forEach((event) => {
          replayed.push(event);
          this.apply(event);
        });
        cursor = batch.nextCursor;

        if (options.betweenPages) await options.betweenPages(pages.length);
      } while (pages[pages.length - 1].hasMore);
    } finally {
      this.replaying = false;
    }

    this.cursor = cursor;
    this.replayCycles.push(replayed);

    const pending = this.buffered;
    this.buffered = [];
    pending.filter((event) => seqOf(event) > this.lastSeq()).forEach((e) => this.apply(e));

    return pages;
  }

  receiveLive(event: DeliveryStatusUpdatedPayload): void {
    if (this.replaying) {
      this.liveDuringReplay += 1;
      this.buffered.push(event);
      return;
    }
    this.apply(event);
  }

  private subscribe(): void {
    const subscribers = liveSubscribers.get(this.deliveryId) ?? new Set<ReconnectingClient>();
    subscribers.add(this);
    liveSubscribers.set(this.deliveryId, subscribers);
  }

  private lastSeq(): number {
    return this.applied.length > 0 ? seqOf(this.applied[this.applied.length - 1]) : 0;
  }

  private apply(event: DeliveryStatusUpdatedPayload): void {
    this.applied.push(event);
    if (event.cursor) this.cursor = event.cursor;
  }
}

// ─── Assertion helpers ───────────────────────────────────────────────────────

interface EventView {
  seq: number;
  event?: string;
  status: string;
  occurredAt?: string;
}

function seqOf(event: DeliveryStatusUpdatedPayload): number {
  if (typeof event.seq !== 'number') throw new Error('event is missing its seq');
  return event.seq;
}

/** Fields that must match between live and replayed copies of an event. */
function views(events: DeliveryStatusUpdatedPayload[]): EventView[] {
  return events.map((e) => ({
    seq: seqOf(e),
    event: e.event,
    status: e.status,
    occurredAt: e.occurredAt,
  }));
}

function seqs(events: DeliveryStatusUpdatedPayload[]): number[] {
  return events.map(seqOf);
}

/** Inclusive integer range; empty when `from > to`. */
function range(from: number, to: number): number[] {
  return Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
}

/** Ground truth: the delivery's log as persisted in MongoDB. */
async function persistedLog(deliveryId: string): Promise<EventView[]> {
  const page = await deliveryEventRepository.listByDelivery(deliveryId, 1, 100);
  return page.data.map((e) => ({
    seq: e.seq,
    event: e.event,
    status: e.toStatus,
    occurredAt: e.occurredAt.toISOString(),
  }));
}

async function expectMatchesBaseline(
  client: ReconnectingClient,
  baseline: ReconnectingClient,
  deliveryId: string,
): Promise<void> {
  expect(seqs(client.applied)).toEqual(range(1, STREAM_LENGTH));
  expect(views(client.applied)).toEqual(views(baseline.applied));
  expect(views(baseline.applied)).toEqual(await persistedLog(deliveryId));
}

// ─── Suite ───────────────────────────────────────────────────────────────────

describe('Socket reconnect replay — ordering and no gaps (#405)', () => {
  let mongod: MongoMemoryServer;
  let ownerId: string;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    // The unique (delivery, seq) index is what makes the log gapless.
    await DeliveryEvent.init();

    const owner = await User.create({
      firstName: 'Replay',
      lastName: 'Owner',
      email: 'replay.owner@swiftchain.test',
      password: 'hashed_password',
      role: 'user',
    });
    ownerId = String(owner._id);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(() => {
    (emitDeliveryStatusUpdated as jest.Mock).mockImplementation(broadcastLive);
  });

  afterEach(async () => {
    liveSubscribers.clear();
    await Promise.all([DeliveryEvent.deleteMany({}), Delivery.deleteMany({})]);
  });

  /** A delivery stream with an always-connected baseline client attached. */
  async function openWithBaseline(): Promise<{
    stream: DeliveryStream;
    baseline: ReconnectingClient;
  }> {
    const stream = await DeliveryStream.open(ownerId);
    const baseline = new ReconnectingClient(ownerId, stream.deliveryId);
    baseline.connect();
    return { stream, baseline };
  }

  describe('disconnect after k events', () => {
    it.each(range(0, STREAM_LENGTH))(
      'after %i event(s): replay covers exactly the missed set, in order',
      async (seenBeforeDrop) => {
        const { stream, baseline } = await openWithBaseline();
        const client = new ReconnectingClient(ownerId, stream.deliveryId);
        client.connect();

        await stream.publish(seenBeforeDrop);
        client.disconnect();
        await stream.publish(STREAM_LENGTH - seenBeforeDrop);

        const pages = await client.reconnect();

        expect(seqs(client.replayCycles[0])).toEqual(range(seenBeforeDrop + 1, STREAM_LENGTH));
        expect(pages[pages.length - 1].hasMore).toBe(false);
        await expectMatchesBaseline(client, baseline, stream.deliveryId);
      },
    );

    it('replayed events carry cursors that resume from that exact position', async () => {
      const { stream } = await openWithBaseline();
      const client = new ReconnectingClient(ownerId, stream.deliveryId);
      client.connect();
      client.disconnect();
      await stream.publish(STREAM_LENGTH);

      await client.reconnect();
      const [, second] = client.replayCycles[0];

      const resumed = await sendReplayRequest(openConnection(ownerId, [stream.deliveryId]), {
        deliveryId: stream.deliveryId,
        cursor: second.cursor,
      });

      expect(resumed.event).toBe('replay_batch');
      expect(seqs((resumed.payload as ReplayBatchPayload).events)).toEqual(range(3, STREAM_LENGTH));
    });
  });

  describe('multiple reconnect cycles', () => {
    /**
     * Schedules: E = publish one event, D = disconnect, R = reconnect.
     * The client starts connected; each schedule publishes the whole stream.
     */
    it.each([
      'E D E E R E D E R',
      'D R E D R E E D E R E',
      'D E R D E R D E R D E R D E R',
      'E E E E E D R D R',
      'D E E E E E R',
    ])('schedule "%s" ends identical to the live baseline', async (schedule) => {
      const { stream, baseline } = await openWithBaseline();
      const client = new ReconnectingClient(ownerId, stream.deliveryId);
      client.connect();

      let missed: number[] = [];
      const expectedCycles: number[][] = [];

      for (const step of schedule.split(' ')) {
        if (step === 'E') {
          await stream.publish();
          missed.push(stream.count);
        } else if (step === 'D') {
          client.disconnect();
          missed = [];
        } else {
          await client.reconnect();
          expectedCycles.push(missed);
          missed = [];
        }
      }

      expect(client.replayCycles.map(seqs)).toEqual(expectedCycles);
      expect(stream.count).toBe(STREAM_LENGTH);
      await expectMatchesBaseline(client, baseline, stream.deliveryId);
    });

    it('stays exactly-once when events land while a replay is paging', async () => {
      const { stream, baseline } = await openWithBaseline();
      const client = new ReconnectingClient(ownerId, stream.deliveryId);
      client.connect();

      await stream.publish(1);
      client.disconnect();
      await stream.publish(2);

      // Publish the rest after the first page: those events reach the client
      // live (it has re-joined the room) *and* show up in later replay pages.
      await client.reconnect({
        limit: 1,
        betweenPages: async (pagesSoFar) => {
          if (pagesSoFar === 1) await stream.publish(STREAM_LENGTH - stream.count);
        },
      });

      expect(client.liveDuringReplay).toBe(2);
      expect(seqs(client.replayCycles[0])).toEqual(range(2, STREAM_LENGTH));
      await expectMatchesBaseline(client, baseline, stream.deliveryId);
    });
  });

  describe('replay cap and pagination', () => {
    it.each([
      [1, [1, 1, 1, 1, 1]],
      [2, [2, 2, 1]],
      [3, [3, 2]],
      [STREAM_LENGTH, [STREAM_LENGTH]],
    ])('limit=%i pages the missed set as %j', async (limit, expectedSizes) => {
      const { stream, baseline } = await openWithBaseline();
      const client = new ReconnectingClient(ownerId, stream.deliveryId);
      client.connect();
      client.disconnect();
      await stream.publish(STREAM_LENGTH);

      const pages = await client.reconnect({ limit });

      expect(pages.map((p) => p.events.length)).toEqual(expectedSizes);
      expect(pages.map((p) => p.hasMore)).toEqual(
        expectedSizes.map((_, i, all) => i < all.length - 1),
      );
      await expectMatchesBaseline(client, baseline, stream.deliveryId);
    });

    it('clamps an oversized limit to the configured cap', async () => {
      const cappedService = new ReplayService({ maxBatchSize: 2 });
      const { stream, baseline } = await openWithBaseline();
      const client = new ReconnectingClient(ownerId, stream.deliveryId, cappedService);
      client.connect();
      client.disconnect();
      await stream.publish(STREAM_LENGTH);

      const pages = await client.reconnect({ limit: 10_000 });

      expect(pages.map((p) => p.events.length)).toEqual([2, 2, 1]);
      await expectMatchesBaseline(client, baseline, stream.deliveryId);
    });

    it('uses SOCKET_REPLAY_MAX_BATCH as the default cap', () => {
      expect(replayService.maxBatchSize).toBe(env.SOCKET_REPLAY_MAX_BATCH);
      expect(() => new ReplayService({ maxBatchSize: 0 })).toThrow(RangeError);
    });

    it('returns an empty final page and a fresh cursor once caught up', async () => {
      const { stream } = await openWithBaseline();
      const client = new ReconnectingClient(ownerId, stream.deliveryId);
      client.connect();
      await stream.publish(STREAM_LENGTH);

      const response = await sendReplayRequest(openConnection(ownerId, [stream.deliveryId]), {
        deliveryId: stream.deliveryId,
        cursor: client.lastCursor,
      });

      expect(response.event).toBe('replay_batch');
      const batch = response.payload as ReplayBatchPayload;
      expect(batch.events).toEqual([]);
      expect(batch.hasMore).toBe(false);

      // The re-issued cursor is itself a valid resume point at the head.
      const again = await sendReplayRequest(openConnection(ownerId, [stream.deliveryId]), {
        deliveryId: stream.deliveryId,
        cursor: batch.nextCursor,
      });
      expect((again.payload as ReplayBatchPayload).events).toEqual([]);
    });
  });

  describe('stale and forged cursors', () => {
    let stream: DeliveryStream;
    let connection: ClientConnection;
    let cursorAtSeq1: string;

    beforeEach(async () => {
      const opened = await openWithBaseline();
      stream = opened.stream;
      await stream.publish(3);
      connection = openConnection(ownerId, [stream.deliveryId]);

      const firstEvent = opened.baseline.applied[0];
      if (!firstEvent.cursor) throw new Error('live broadcast carried no cursor');
      cursorAtSeq1 = firstEvent.cursor;
    });

    async function replayWith(cursor: unknown): Promise<ReplayErrorPayload> {
      const response = await sendReplayRequest(connection, {
        deliveryId: stream.deliveryId,
        cursor,
      });
      return expectRejection(response);
    }

    afterEach(() => {
      // A refused request must never leak a partial page.
      expect(connection.outbox.filter((r) => r.event === 'replay_batch')).toEqual([]);
    });

    it('rejects a cursor whose signature was tampered with', async () => {
      const [body, signature] = cursorAtSeq1.split('.');
      const flipped = signature.endsWith('A') ? 'B' : 'A';
      const rejection = await replayWith(`${body}.${signature.slice(0, -1)}${flipped}`);

      expect(rejection.code).toBe('CURSOR_INVALID_SIGNATURE');
    });

    it('rejects a cursor whose position was rewritten to skip events', async () => {
      const [body, signature] = cursorAtSeq1.split('.');
      const decoded = JSON.parse(Buffer.from(body, 'base64url').toString('utf-8'));
      const skipped = Buffer.from(JSON.stringify({ ...decoded, s: 2 })).toString('base64url');

      const rejection = await replayWith(`${skipped}.${signature}`);

      expect(rejection.code).toBe('CURSOR_INVALID_SIGNATURE');
    });

    it('rejects a cursor signed with a different secret', async () => {
      const foreign = new ReplayService({ secret: 'some-other-deployment-secret' });

      const rejection = await replayWith(foreign.issueCursor(stream.deliveryId, 1));

      expect(rejection.code).toBe('CURSOR_INVALID_SIGNATURE');
    });

    it.each([[''], ['not-a-cursor'], ['a.b.c'], [42], [{ seq: 1 }], [true]])(
      'rejects malformed cursor %p',
      async (cursor) => {
        const rejection = await replayWith(cursor);

        expect(rejection.code).toBe('CURSOR_MALFORMED');
      },
    );

    it('rejects a cursor issued for a different delivery', async () => {
      const other = await DeliveryStream.open(ownerId);
      await other.publish(2);
      connection = openConnection(ownerId, [stream.deliveryId, other.deliveryId]);

      const response = await sendReplayRequest(connection, {
        deliveryId: other.deliveryId,
        cursor: cursorAtSeq1,
      });

      expect(expectRejection(response).code).toBe('CURSOR_SCOPE_MISMATCH');
    });

    it('rejects a cursor older than SOCKET_REPLAY_CURSOR_TTL_MS', async () => {
      const stale = encodeReplayCursor(
        {
          deliveryId: stream.deliveryId,
          seq: 1,
          issuedAt: Date.now() - env.SOCKET_REPLAY_CURSOR_TTL_MS - 1000,
        },
        env.JWT_SECRET,
      );

      const rejection = await replayWith(stale);

      expect(rejection.code).toBe('CURSOR_EXPIRED');
    });

    it('rejects a cursor positioned beyond the head of the log', async () => {
      const ahead = replayService.issueCursor(stream.deliveryId, stream.count + 5);

      const rejection = await replayWith(ahead);

      expect(rejection.code).toBe('CURSOR_AHEAD_OF_LOG');
    });

    it('refuses to replay across a hole in history instead of skipping it', async () => {
      await DeliveryEvent.deleteOne({ delivery: stream.deliveryId, seq: 2 });

      const rejection = await replayWith(cursorAtSeq1);

      expect(rejection.code).toBe('HISTORY_GAP');
    });
  });

  describe('request guards', () => {
    let stream: DeliveryStream;

    beforeEach(async () => {
      stream = await DeliveryStream.open(ownerId);
      await stream.publish(2);
    });

    it('rejects an unauthenticated socket', async () => {
      const response = await sendReplayRequest(openConnection(undefined, [stream.deliveryId]), {
        deliveryId: stream.deliveryId,
      });

      expect(expectRejection(response).code).toBe('UNAUTHENTICATED');
    });

    it('rejects a socket that has not re-joined the delivery room', async () => {
      const response = await sendReplayRequest(openConnection(ownerId, []), {
        deliveryId: stream.deliveryId,
      });

      expect(expectRejection(response).code).toBe('NOT_SUBSCRIBED');
    });

    it.each([[null], ['delivery'], [{}], [{ deliveryId: 7 }]])(
      'rejects payload %p',
      async (payload) => {
        const response = await sendReplayRequest(
          openConnection(ownerId, [stream.deliveryId]),
          payload,
        );

        expect(expectRejection(response).code).toBe('INVALID_REQUEST');
      },
    );

    it.each([[0], [-1], [1.5], ['10']])('rejects limit %p', async (limit) => {
      const response = await sendReplayRequest(openConnection(ownerId, [stream.deliveryId]), {
        deliveryId: stream.deliveryId,
        limit,
      });

      expect(expectRejection(response).code).toBe('INVALID_REQUEST');
    });

    it('reports a storage failure as INTERNAL without leaking details', async () => {
      const spy = jest
        .spyOn(deliveryEventRepository, 'listAfterSeq')
        .mockRejectedValueOnce(new Error('connection reset by mongod-0'));

      try {
        const response = await sendReplayRequest(openConnection(ownerId, [stream.deliveryId]), {
          deliveryId: stream.deliveryId,
        });
        const rejection = expectRejection(response);

        expect(rejection.code).toBe('INTERNAL');
        expect(rejection.message).not.toContain('mongod');
      } finally {
        spy.mockRestore();
      }
    });
  });
});
