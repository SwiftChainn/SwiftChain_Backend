/**
 * Admin live channel: indexer lag, processed counts and errors (#408).
 *
 * Real: MongoDB (in-memory) for users, the audit log, EventLog and the
 * IndexerStatus checkpoint; the EventPoller ingesting a ledger range; the
 * lag monitor; the telemetry hub, Prometheus counters and AdminChannel.
 *
 * Stand-ins: the Soroban RPC node (a fixed head ledger and event list) and
 * the Socket.IO room registry that fan-out reads with `fetchSockets()`.
 */
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { rpc as StellarRpc, xdr } from '@stellar/stellar-sdk';

jest.mock('../../../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

import { sorobanService } from '../../../src/blockchain/soroban.service';
import env from '../../../src/config/env';
import logger from '../../../src/config/logger';
import { stellarConfig } from '../../../src/config/stellar';
import { UserRole, UserStatus } from '../../../src/interfaces/IUser';
import AuditLog from '../../../src/models/AuditLog';
import EventLog from '../../../src/models/EventLog';
import { IndexerAlert } from '../../../src/models/IndexerAlert';
import { IndexerStatus } from '../../../src/models/IndexerStatus';
import User from '../../../src/models/User';
import { ADMIN_CHANNEL_ACCESS_ACTION, auditService } from '../../../src/services/auditService';
import { EventPoller } from '../../../src/services/eventPoller';
import { indexerTelemetryService } from '../../../src/services/indexerTelemetryService';
import { checkIndexerLag } from '../../../src/services/monitorService';
import { prometheusMetricsService } from '../../../src/services/prometheusMetricsService';
import type {
  ISorobanRpcClient,
  SorobanGetEventsRequest,
} from '../../../src/services/providers/sorobanRpcClient';
import {
  ADMIN_CHANNEL_VERSION,
  ADMIN_INDEXER_ROOM,
  AdminChannel,
} from '../../../src/sockets/adminChannel';
import { tenantIsolationService, TenantFanoutServer } from '../../../src/sockets/multiTenancy';
import { StreamRateLimiter } from '../../../src/sockets/rateLimit';
import {
  IndexerErrorFrame,
  IndexerLagFrame,
  IndexerProcessedFrame,
  SocketData,
} from '../../../src/sockets/socket.types';

// ─── Stand-ins ───────────────────────────────────────────────────────────────

const NETWORK = 'testnet';
const CONTRACT_ID = 'CADMINCHANNELTESTCONTRACT';
const TOPIC = 'escrow_funded';

class FakeRpcNode {
  constructor(
    private readonly head: number,
    private readonly events: StellarRpc.Api.EventResponse[] = [],
    private readonly failure?: Error,
  ) {}

  asClient(): ISorobanRpcClient {
    return this as unknown as ISorobanRpcClient;
  }

  async getLatestLedger(): Promise<{ sequence: number }> {
    return { sequence: this.head };
  }

  async getEvents(
    request: SorobanGetEventsRequest,
  ): Promise<{ latestLedger: number; events: StellarRpc.Api.EventResponse[]; cursor: string }> {
    if (this.failure) throw this.failure;
    const start =
      request.cursor !== undefined
        ? Number(request.cursor)
        : this.events.filter((e) => e.ledger < (request.startLedger ?? 0)).length;
    const page = this.events.slice(start, start + (request.limit ?? 100));
    return { latestLedger: this.head, events: page, cursor: String(start + page.length) };
  }
}

const ledgerEvent = (ledger: number, txHash: string): StellarRpc.Api.EventResponse =>
  ({
    id: `ev-${ledger}`,
    type: 'contract',
    ledger,
    ledgerClosedAt: '2026-12-20T00:00:00Z',
    contractId: CONTRACT_ID,
    txHash,
    topic: [xdr.ScVal.scvSymbol(TOPIC)],
    value: xdr.ScVal.scvVoid(),
    inSuccessfulContractCall: true,
    pagingToken: `ev-${ledger}`,
  }) as unknown as StellarRpc.Api.EventResponse;

interface Received {
  event: string;
  payload: unknown;
}

class FakeConnection {
  readonly id = `socket-${new Types.ObjectId().toHexString()}`;
  readonly rooms = new Set<string>([this.id]);
  readonly data: SocketData = { connectedAt: Date.now() };
  readonly received: Received[] = [];
  readonly conn = { writeBuffer: [] as unknown[] };

  emit(event: string, payload?: unknown): boolean {
    this.received.push({ event, payload });
    return true;
  }

  join(room: string): void {
    this.rooms.add(room);
  }

  leave(room: string): void {
    this.rooms.delete(room);
  }

  frames<T>(event: string): T[] {
    return this.received.filter((r) => r.event === event).map((r) => r.payload as T);
  }
}

function roomRegistry(connections: FakeConnection[]): TenantFanoutServer {
  return {
    in: (rooms: string | string[]) => ({
      fetchSockets: async (): Promise<FakeConnection[]> => {
        const wanted = Array.isArray(rooms) ? rooms : [rooms];
        return connections.filter((c) => wanted.some((room) => c.rooms.has(room)));
      },
    }),
  } as unknown as TenantFanoutServer;
}

// ─── Fixtures ────────────────────────────────────────────────────────────────

async function createUser(role: UserRole, label: string, status?: UserStatus): Promise<string> {
  const user = await User.create({
    firstName: label,
    lastName: 'Ops',
    email: `${label.toLowerCase()}.${new Types.ObjectId().toHexString()}@swiftchain.test`,
    password: 'hashed_password',
    role,
    ...(status ? { status } : {}),
  });
  return String(user._id);
}

/** A connection as connectionHandler sets it up: tenant resolved from the DB. */
async function connectAs(userId: string): Promise<FakeConnection> {
  const connection = new FakeConnection();
  connection.data.userId = userId;
  connection.data.tenant = (await tenantIsolationService.resolveContext(userId)) ?? undefined;
  return connection;
}

async function seedCheckpoint(network: string, lastProcessedLedger: number): Promise<void> {
  await IndexerStatus.updateOne(
    { network },
    { $set: { lastProcessedLedger, lastProcessedAt: new Date() } },
    { upsert: true },
  );
}

function pollerFor(rpc: FakeRpcNode, failingTx?: string, paused = false): EventPoller {
  return new EventPoller({
    rpc: rpc.asClient(),
    network: NETWORK,
    contractId: CONTRACT_ID,
    subscriptions: [
      {
        eventType: 'escrow',
        topic: TOPIC,
        handle: async (event): Promise<void> => {
          if (event.txHash === failingTx) throw new Error(`escrow ${event.txHash} not found`);
        },
      },
    ],
    intervalMs: 60_000,
    pageSize: 50,
    validatePayloads: false,
    isPaused: () => paused,
  });
}

// ─── Suite ───────────────────────────────────────────────────────────────────

describe('Admin live channel (#408)', () => {
  let mongod: MongoMemoryServer;
  let channel: AdminChannel;
  let admin: string;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await Promise.all([EventLog.init(), IndexerStatus.init()]);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    prometheusMetricsService.resetIndexerMetrics();
    channel = new AdminChannel({ limiter: new StreamRateLimiter() });
    admin = await createUser(UserRole.ADMIN, 'Admin');
  });

  afterEach(async () => {
    channel.detach();
    jest.restoreAllMocks();
    await Promise.all([
      User.deleteMany({}),
      AuditLog.deleteMany({}),
      EventLog.deleteMany({}),
      IndexerStatus.deleteMany({}),
      IndexerAlert.deleteMany({}),
    ]);
  });

  /** An admin connection already in the channel, with the channel attached. */
  async function adminWatching(): Promise<FakeConnection> {
    const watcher = await connectAs(admin);
    watcher.join(ADMIN_INDEXER_ROOM);
    channel.attach(roomRegistry([watcher]));
    return watcher;
  }

  describe('authorization', () => {
    async function auditTrail(): Promise<
      Array<{ actor: string; outcome: string; reason: unknown }>
    > {
      const entries = await AuditLog.find({ action: ADMIN_CHANNEL_ACCESS_ACTION })
        .sort({ createdAt: 1 })
        .lean();
      return entries.map((e) => ({
        actor: String(e.actor),
        outcome: e.meta?.outcome,
        reason: e.meta?.reason,
      }));
    }

    it('admits an active admin and audits the grant', async () => {
      await expect(channel.authorizeJoin(admin)).resolves.toEqual({ allowed: true });
      await expect(auditTrail()).resolves.toEqual([
        { actor: admin, outcome: 'granted', reason: null },
      ]);
    });

    it.each([UserRole.USER, UserRole.DRIVER, UserRole.ENTERPRISE])(
      'refuses a %s and audits the denial with a log',
      async (role) => {
        const member = await createUser(role, `Member${role}`);

        await expect(channel.authorizeJoin(member)).resolves.toEqual({
          allowed: false,
          reason: 'not_admin',
        });
        await expect(auditTrail()).resolves.toEqual([
          { actor: member, outcome: 'denied', reason: 'not_admin' },
        ]);
        expect((logger.warn as jest.Mock).mock.calls.flat().join('\n')).toContain(
          `userId=${member} role=${role} reason=not_admin`,
        );
      },
    );

    it('refuses a suspended admin', async () => {
      const suspended = await createUser(UserRole.ADMIN, 'Suspended', UserStatus.SUSPENDED);

      await expect(channel.authorizeJoin(suspended)).resolves.toEqual({
        allowed: false,
        reason: 'unauthenticated',
      });
      await expect(auditTrail()).resolves.toEqual([
        { actor: suspended, outcome: 'denied', reason: 'unauthenticated' },
      ]);
    });

    it('refuses anonymous connections without writing an actorless audit entry', async () => {
      await expect(channel.authorizeJoin(undefined)).resolves.toEqual({
        allowed: false,
        reason: 'unauthenticated',
      });
      await expect(auditTrail()).resolves.toEqual([]);
    });

    it('re-reads the role at join, so a demoted admin is refused despite a stale context', async () => {
      const connection = await connectAs(admin);
      expect(connection.data.tenant?.isGlobal).toBe(true);

      await User.updateOne({ _id: admin }, { $set: { role: UserRole.USER } });

      await expect(channel.authorizeJoin(admin)).resolves.toEqual({
        allowed: false,
        reason: 'not_admin',
      });
    });

    it('refuses a grant that cannot be audited', async () => {
      jest
        .spyOn(auditService, 'recordAdminChannelAccess')
        .mockRejectedValueOnce(new Error('audit store unavailable'));

      await expect(channel.authorizeJoin(admin)).resolves.toEqual({
        allowed: false,
        reason: 'audit_unavailable',
      });
    });

    it('never delivers frames to a non-admin socket smuggled into the room', async () => {
      const watcher = await connectAs(admin);
      const intruder = await connectAs(await createUser(UserRole.USER, 'Intruder'));
      watcher.join(ADMIN_INDEXER_ROOM);
      intruder.join(ADMIN_INDEXER_ROOM);
      channel.attach(roomRegistry([watcher, intruder]));
      await seedCheckpoint(NETWORK, 10);

      await pollerFor(new FakeRpcNode(12)).pollOnce();
      await channel.flush();

      expect(watcher.frames('indexer_lag')).toHaveLength(1);
      expect(intruder.received).toEqual([]);
      expect(intruder.rooms.has(ADMIN_INDEXER_ROOM)).toBe(false);
    });
  });

  describe('payload contents', () => {
    it('reports lag, a handler failure and processed counts for one poll cycle', async () => {
      const watcher = await adminWatching();
      await seedCheckpoint(NETWORK, 100);
      const rpc = new FakeRpcNode(105, [
        ledgerEvent(101, 'tx-101'),
        ledgerEvent(102, 'tx-102'),
        ledgerEvent(103, 'tx-103'),
      ]);

      await pollerFor(rpc, 'tx-103').pollOnce();
      await channel.flush();

      expect(watcher.received.map((r) => r.event)).toEqual([
        'indexer_lag',
        'indexer_error',
        'indexer_processed',
      ]);
      const [lag] = watcher.frames<IndexerLagFrame>('indexer_lag');
      const [error] = watcher.frames<IndexerErrorFrame>('indexer_error');
      const [processed] = watcher.frames<IndexerProcessedFrame>('indexer_processed');

      expect(lag).toEqual({
        version: ADMIN_CHANNEL_VERSION,
        seq: 1,
        network: NETWORK,
        observedAt: expect.any(String),
        source: 'poller',
        processedLedger: 100,
        networkLedger: 105,
        lagLedgers: 5,
        thresholdLedgers: env.INDEXER_LAG_ALERT_THRESHOLD,
        breached: 5 > env.INDEXER_LAG_ALERT_THRESHOLD,
      });
      expect(error).toEqual({
        version: ADMIN_CHANNEL_VERSION,
        seq: 2,
        network: NETWORK,
        observedAt: expect.any(String),
        kind: 'handler_failed',
        message: 'escrow tx-103 not found',
        eventType: 'escrow',
        ledger: 103,
        transactionHash: 'tx-103',
        ingestionErrorsTotal: 0,
      });
      expect(processed).toEqual({
        version: ADMIN_CHANNEL_VERSION,
        seq: 3,
        network: NETWORK,
        observedAt: expect.any(String),
        fromLedger: 101,
        toLedger: 105,
        fetched: 3,
        processed: 2,
        duplicates: 0,
        failed: 1,
        totals: { processed: { escrow: 2 }, failed: { escrow: 1 } },
      });
    });

    it('matches what the cycle persisted to the database', async () => {
      const watcher = await adminWatching();
      await seedCheckpoint(NETWORK, 200);

      await pollerFor(
        new FakeRpcNode(204, [ledgerEvent(201, 'tx-201'), ledgerEvent(202, 'tx-202')]),
        'tx-202',
      ).pollOnce();
      await channel.flush();

      const [processed] = watcher.frames<IndexerProcessedFrame>('indexer_processed');
      const [checkpoint, processedRows, failedRows] = await Promise.all([
        IndexerStatus.findOne({ network: NETWORK }).lean(),
        EventLog.countDocuments({ status: 'processed' }),
        EventLog.countDocuments({ status: 'failed' }),
      ]);
      expect(processed.toLedger).toBe(checkpoint?.lastProcessedLedger);
      expect(processed.processed).toBe(processedRows);
      expect(processed.failed).toBe(failedRows);
    });

    it('reports a failed poll cycle with the ingestion error total', async () => {
      const watcher = await adminWatching();
      await seedCheckpoint(NETWORK, 300);
      const poller = pollerFor(new FakeRpcNode(303, [], new Error('ECONNRESET: socket hang up')));

      // runCycle is the scheduled path that catches and reports cycle failures.
      await (poller as unknown as { runCycle(): Promise<void> }).runCycle();
      await channel.flush();

      const errors = watcher.frames<IndexerErrorFrame>('indexer_error');
      expect(errors).toEqual([
        expect.objectContaining({
          version: ADMIN_CHANNEL_VERSION,
          kind: 'cycle_failed',
          network: NETWORK,
          message: 'ECONNRESET: socket hang up',
          ingestionErrorsTotal: 1,
        }),
      ]);
      expect((await IndexerStatus.findOne({ network: NETWORK }).lean())?.lastProcessedLedger).toBe(
        300,
      );
    });

    it('reports paused ingestion as an error frame', async () => {
      const watcher = await adminWatching();
      await seedCheckpoint(NETWORK, 400);

      await pollerFor(new FakeRpcNode(410), undefined, true).pollOnce();
      await channel.flush();

      expect(watcher.frames<IndexerErrorFrame>('indexer_error')).toEqual([
        expect.objectContaining({ kind: 'ingestion_paused', ledger: 400 }),
      ]);
      expect(watcher.frames('indexer_lag')).toEqual([]);
    });

    it('reports DB-backed lag checks from the monitor', async () => {
      const watcher = await adminWatching();
      await seedCheckpoint(stellarConfig.network, 500);
      const head = 500 + env.INDEXER_LAG_ALERT_THRESHOLD + 25;
      jest.spyOn(sorobanService, 'getLatestLedger').mockResolvedValue(head);

      await checkIndexerLag();
      await channel.flush();

      expect(watcher.frames<IndexerLagFrame>('indexer_lag')).toEqual([
        expect.objectContaining({
          version: ADMIN_CHANNEL_VERSION,
          source: 'monitor',
          network: stellarConfig.network,
          processedLedger: 500,
          networkLedger: head,
          lagLedgers: head - 500,
          breached: true,
        }),
      ]);
    });

    it('records the existing Prometheus indexer counters from the pipeline', async () => {
      await seedCheckpoint(NETWORK, 600);

      await pollerFor(
        new FakeRpcNode(603, [ledgerEvent(601, 'tx-601'), ledgerEvent(602, 'tx-602')]),
        'tx-601',
      ).pollOnce();

      expect(prometheusMetricsService.getIndexerMetricsSnapshot()).toMatchObject({
        eventsProcessed: { escrow: 1 },
        eventsFailed: { escrow: 1 },
        lastProcessedLedger: 603,
        lagLedgers: 3,
      });
    });
  });

  describe('cadence and delivery', () => {
    it('emits only on metric updates: nothing while idle, one lag frame per cycle', async () => {
      const watcher = await adminWatching();
      await seedCheckpoint(NETWORK, 700);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(watcher.received).toEqual([]);

      const poller = pollerFor(new FakeRpcNode(700));
      await poller.pollOnce();
      await poller.pollOnce();
      await channel.flush();

      // Idle cycles: lag is reported, but no processed frame without new events.
      expect(watcher.received.map((r) => r.event)).toEqual(['indexer_lag', 'indexer_lag']);
      expect(watcher.frames<IndexerLagFrame>('indexer_lag').map((f) => f.seq)).toEqual([1, 2]);
    });

    it('sends a joining admin the latest lag and processed frames', async () => {
      const early = await adminWatching();
      await seedCheckpoint(NETWORK, 800);
      await pollerFor(new FakeRpcNode(802, [ledgerEvent(801, 'tx-801')])).pollOnce();
      await channel.flush();

      const late = await connectAs(admin);
      channel.sendSnapshot(late);

      expect(late.received).toEqual([
        { event: 'indexer_lag', payload: early.frames('indexer_lag')[0] },
        { event: 'indexer_processed', payload: early.frames('indexer_processed')[0] },
      ]);
    });

    it('respects the per-connection backlog cap', async () => {
      const limiter = new StreamRateLimiter({
        maxTopicsPerConnection: 5,
        maxMessagesPerSecond: 5,
        messageBurst: 5,
        maxBacklog: 2,
        exemptUserIds: [],
      });
      channel = new AdminChannel({ limiter });
      const watcher = await connectAs(admin);
      watcher.join(ADMIN_INDEXER_ROOM);
      watcher.conn.writeBuffer = [1, 2, 3];
      limiter.register(watcher.id, admin);
      channel.attach(roomRegistry([watcher]));
      await seedCheckpoint(NETWORK, 900);

      await pollerFor(new FakeRpcNode(901)).pollOnce();
      await pollerFor(new FakeRpcNode(902)).pollOnce();
      await channel.flush();

      expect(watcher.frames('indexer_lag')).toEqual([]);
      expect(watcher.frames('rate_limit_error')).toHaveLength(1);
    });

    it('stops relaying once detached', async () => {
      const watcher = await adminWatching();
      const listenersWhileAttached = indexerTelemetryService.listenerCount;
      channel.detach();
      await seedCheckpoint(NETWORK, 1000);

      await pollerFor(new FakeRpcNode(1001)).pollOnce();
      await channel.flush();

      expect(watcher.received).toEqual([]);
      expect(indexerTelemetryService.listenerCount).toBe(listenersWhileAttached - 3);
    });
  });
});
