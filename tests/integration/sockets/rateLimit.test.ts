/**
 * Per-connection rate limiting and subscription budgets (#407).
 *
 * Real: MongoDB (in-memory) for users, fleets, deliveries and tenant
 * resolution; StreamRateLimiter; TenantIsolationService fan-out; the
 * versioned socket metrics route.
 *
 * Stand-ins: the clock (injected, so token-bucket boundaries are exact) and
 * the Socket.IO connection object. A connection's engine.io `writeBuffer`
 * is what the limiter reads as its outbound backlog.
 */
import express from 'express';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';

jest.mock('../../../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

import env from '../../../src/config/env';
import logger from '../../../src/config/logger';
import { UserRole, UserStatus } from '../../../src/interfaces/IUser';
import Delivery from '../../../src/models/Delivery';
import User from '../../../src/models/User';
import socketMetricsRoutes from '../../../src/routes/socketMetricsRoutes';
import socketMetricsService from '../../../src/services/socketMetricsService';
import { deliveryRoom } from '../../../src/sockets/location.service';
import { TenantFanoutServer, TenantIsolationService } from '../../../src/sockets/multiTenancy';
import {
  createInboundRateLimiter,
  joinedTopicCount,
  pendingOutboundFrames,
  rateLimitConfigFromEnv,
  StreamRateLimitConfig,
  StreamRateLimiter,
} from '../../../src/sockets/rateLimit';
import { RateLimitErrorPayload, SocketData } from '../../../src/sockets/socket.types';

// ─── Harness ─────────────────────────────────────────────────────────────────

let clock: number;
const now = (): number => clock;

function limiterWith(overrides: Partial<StreamRateLimitConfig> = {}): StreamRateLimiter {
  return new StreamRateLimiter(
    {
      maxTopicsPerConnection: 3,
      maxMessagesPerSecond: 5,
      messageBurst: 5,
      maxBacklog: 3,
      exemptUserIds: [],
      ...overrides,
    },
    now,
  );
}

interface Emitted {
  event: string;
  payload: unknown;
}

class FakeConnection {
  readonly id = `socket-${new Types.ObjectId().toHexString()}`;
  readonly rooms = new Set<string>([this.id]);
  readonly data: SocketData = { connectedAt: Date.now() };
  readonly emitted: Emitted[] = [];
  /** engine.io's queue of frames not yet written to the transport. */
  readonly conn = { writeBuffer: [] as unknown[] };

  emit(event: string, payload?: unknown): boolean {
    this.emitted.push({ event, payload });
    return true;
  }

  join(room: string): void {
    this.rooms.add(room);
  }

  leave(room: string): void {
    this.rooms.delete(room);
  }

  backlogged(frames: number): void {
    this.conn.writeBuffer = Array.from({ length: frames }, (_, i) => i);
  }

  of(event: string): unknown[] {
    return this.emitted.filter((e) => e.event === event).map((e) => e.payload);
  }
}

function fanoutServer(connections: FakeConnection[]): TenantFanoutServer {
  return {
    in: (rooms: string | string[]) => ({
      fetchSockets: async (): Promise<FakeConnection[]> => {
        const wanted = Array.isArray(rooms) ? rooms : [rooms];
        return connections.filter((c) => wanted.some((room) => c.rooms.has(room)));
      },
    }),
  } as unknown as TenantFanoutServer;
}

function violations(): Record<string, number> {
  return socketMetricsService.getMetrics().rateLimits.violations;
}

function warned(fragment: string): number {
  return (logger.warn as jest.Mock).mock.calls.filter(([m]) => String(m).includes(fragment)).length;
}

async function createUser(role: UserRole, label: string, status?: UserStatus): Promise<string> {
  const user = await User.create({
    firstName: label,
    lastName: 'Budget',
    email: `${label.toLowerCase()}.${new Types.ObjectId().toHexString()}@swiftchain.test`,
    password: 'hashed_password',
    role,
    ...(status ? { status } : {}),
  });
  return String(user._id);
}

// ─── Suite ───────────────────────────────────────────────────────────────────

describe('Socket rate limiting and subscription budgets (#407)', () => {
  let mongod: MongoMemoryServer;
  const tenancy = new TenantIsolationService();

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(() => {
    clock = 1_700_000_000_000;
    jest.clearAllMocks();
    socketMetricsService.reset();
  });

  afterEach(async () => {
    await Promise.all([User.deleteMany({}), Delivery.deleteMany({})]);
  });

  describe('configuration', () => {
    it('reads validated limits from the environment', () => {
      expect(rateLimitConfigFromEnv()).toEqual({
        maxTopicsPerConnection: env.SOCKET_MAX_TOPICS_PER_CONNECTION,
        maxMessagesPerSecond: env.SOCKET_MAX_MESSAGES_PER_SECOND,
        messageBurst: env.SOCKET_MESSAGE_BURST,
        maxBacklog: env.SOCKET_MAX_BACKLOG,
        exemptUserIds: env.SOCKET_RATE_LIMIT_EXEMPT_USER_IDS,
      });
    });

    it.each<[string, Partial<StreamRateLimitConfig>]>([
      ['zero topics', { maxTopicsPerConnection: 0 }],
      ['fractional rate', { maxMessagesPerSecond: 1.5 }],
      ['zero backlog', { maxBacklog: 0 }],
      ['burst below rate', { maxMessagesPerSecond: 10, messageBurst: 5 }],
    ])('refuses an invalid config (%s)', (_label, overrides) => {
      expect(() => limiterWith(overrides)).toThrow(RangeError);
    });
  });

  describe('topic budget (subscribe boundary)', () => {
    it('allows joins up to the limit and refuses the next with a typed error', () => {
      const limiter = limiterWith({ maxTopicsPerConnection: 3 });
      const connection = new FakeConnection();
      limiter.register(connection.id);

      for (let i = 0; i < 3; i += 1) {
        const room = deliveryRoom(new Types.ObjectId().toHexString());
        expect(
          limiter.checkSubscription(connection.id, joinedTopicCount(connection), room),
        ).toEqual({ allowed: true });
        connection.join(room);
      }

      const fourth = deliveryRoom(new Types.ObjectId().toHexString());
      const decision = limiter.checkSubscription(
        connection.id,
        joinedTopicCount(connection),
        fourth,
      );

      expect(joinedTopicCount(connection)).toBe(3);
      expect(decision).toEqual({
        allowed: false,
        notify: true,
        error: {
          code: 'TOPIC_LIMIT_EXCEEDED',
          message: 'Subscription limit of 3 topics reached; leave a room first',
          limit: 3,
          room: fourth,
        },
      });
      expect(violations().TOPIC_LIMIT_EXCEEDED).toBe(1);
      expect(warned('TOPIC_LIMIT_EXCEEDED')).toBe(1);
    });

    it('frees a slot when a room is left', () => {
      const limiter = limiterWith({ maxTopicsPerConnection: 1 });
      const connection = new FakeConnection();
      connection.join('delivery:a');

      expect(
        limiter.checkSubscription(connection.id, joinedTopicCount(connection), 'b').allowed,
      ).toBe(false);
      connection.leave('delivery:a');
      expect(
        limiter.checkSubscription(connection.id, joinedTopicCount(connection), 'b').allowed,
      ).toBe(true);
    });

    it("does not count the socket's private room as a topic", () => {
      expect(joinedTopicCount(new FakeConnection())).toBe(0);
    });
  });

  describe('message rate (inbound boundary)', () => {
    it('admits exactly the burst, then refuses with a retry hint', () => {
      const limiter = limiterWith({ maxMessagesPerSecond: 5, messageBurst: 5 });
      limiter.register('s1');

      for (let i = 0; i < 5; i += 1) {
        expect(limiter.consumeMessage('s1', 'join_room')).toEqual({ allowed: true });
      }
      const refused = limiter.consumeMessage('s1', 'join_room');

      expect(refused).toEqual({
        allowed: false,
        notify: true,
        error: {
          code: 'MESSAGE_RATE_EXCEEDED',
          message: 'Message rate limit of 5/s exceeded; message dropped',
          limit: 5,
          event: 'join_room',
          retryAfterMs: 200,
        },
      });
    });

    it('refills at the sustained rate, capped at the burst', () => {
      const limiter = limiterWith({ maxMessagesPerSecond: 2, messageBurst: 6 });
      limiter.register('s1');
      for (let i = 0; i < 6; i += 1) limiter.consumeMessage('s1', 'typing');
      expect(limiter.consumeMessage('s1', 'typing').allowed).toBe(false);

      clock += 1000; // two tokens back, not six
      expect(limiter.consumeMessage('s1', 'typing').allowed).toBe(true);
      expect(limiter.consumeMessage('s1', 'typing').allowed).toBe(true);
      expect(limiter.consumeMessage('s1', 'typing').allowed).toBe(false);

      clock += 60_000; // a long idle period still only restores the burst
      for (let i = 0; i < 6; i += 1) {
        expect(limiter.consumeMessage('s1', 'typing').allowed).toBe(true);
      }
      expect(limiter.consumeMessage('s1', 'typing').allowed).toBe(false);
    });

    it('notifies and logs once per streak but counts every dropped message', () => {
      const limiter = limiterWith({ maxMessagesPerSecond: 1, messageBurst: 1 });
      limiter.register('s1');
      limiter.consumeMessage('s1', 'message');

      const streak = [1, 2, 3].map(() => limiter.consumeMessage('s1', 'message'));
      expect(streak.map((d) => (d.allowed ? 'ok' : d.notify))).toEqual([true, false, false]);
      expect(violations().MESSAGE_RATE_EXCEEDED).toBe(3);
      expect(warned('MESSAGE_RATE_EXCEEDED')).toBe(1);

      clock += 1000;
      expect(limiter.consumeMessage('s1', 'message').allowed).toBe(true);
      const nextStreak = limiter.consumeMessage('s1', 'message');
      expect(nextStreak.allowed === false && nextStreak.notify).toBe(true);
    });

    it('never meters heartbeat pongs', () => {
      const limiter = limiterWith({ maxMessagesPerSecond: 1, messageBurst: 1 });
      limiter.register('s1');
      limiter.consumeMessage('s1', 'message');

      expect(limiter.consumeMessage('s1', 'pong')).toEqual({ allowed: true });
    });

    it('drops refused packets before any handler runs and tells the client once', () => {
      const limiter = limiterWith({ maxMessagesPerSecond: 2, messageBurst: 2 });
      const connection = new FakeConnection();
      limiter.register(connection.id);
      const middleware = createInboundRateLimiter(connection, limiter);
      const next = jest.fn();

      for (let i = 0; i < 5; i += 1) middleware(['read_receipt', { deliveryId: 'x' }], next);

      expect(next).toHaveBeenCalledTimes(2);
      expect(next).toHaveBeenCalledWith();
      const errors = connection.of('rate_limit_error') as RateLimitErrorPayload[];
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ code: 'MESSAGE_RATE_EXCEEDED', event: 'read_receipt' });
    });
  });

  describe('backlog (emit boundary)', () => {
    it('admits below the cap and drops at it, notifying once per streak', () => {
      const limiter = limiterWith({ maxBacklog: 3 });
      limiter.register('s1');

      expect(limiter.admitOutbound('s1', 2, 'delivery_status_updated')).toEqual({ allowed: true });
      const atCap = limiter.admitOutbound('s1', 3, 'delivery_status_updated');
      const stillOver = limiter.admitOutbound('s1', 9, 'delivery_status_updated');

      expect(atCap).toEqual({
        allowed: false,
        notify: true,
        error: {
          code: 'BACKLOG_EXCEEDED',
          message:
            'Outbound backlog of 3 frames exceeded; events dropped, use replay_request to recover',
          limit: 3,
          event: 'delivery_status_updated',
        },
      });
      expect(stillOver.allowed === false && stillOver.notify).toBe(false);
      expect(violations().BACKLOG_EXCEEDED).toBe(2);

      // Drained: frames flow again, and a new streak notifies again.
      expect(limiter.admitOutbound('s1', 0, 'delivery_status_updated').allowed).toBe(true);
      const again = limiter.admitOutbound('s1', 3, 'delivery_status_updated');
      expect(again.allowed === false && again.notify).toBe(true);
    });

    it('drops silently for sockets it no longer tracks', () => {
      const decision = limiterWith().admitOutbound('gone', 3, 'handoff_event');
      expect(decision.allowed === false && decision.notify).toBe(false);
    });

    it("reads engine.io's write buffer as the backlog", () => {
      const connection = new FakeConnection();
      connection.backlogged(7);

      expect(pendingOutboundFrames(connection)).toBe(7);
      expect(pendingOutboundFrames({})).toBe(0);
      expect(pendingOutboundFrames(null)).toBe(0);
    });

    it('withholds fan-out frames from a backlogged consumer until it drains', async () => {
      const customer = await createUser(UserRole.USER, 'Customer');
      const delivery = await Delivery.create({
        trackingNumber: `TRK-${new Types.ObjectId().toHexString()}`,
        userId: customer,
        pickup: { address: '3 Ozumba Mbadiwe, Lagos' },
        dropoff: { address: '7 Awolowo Road, Ikoyi' },
      });
      const deliveryId = String(delivery._id);

      const limiter = limiterWith({ maxBacklog: 2 });
      const fanout = new TenantIsolationService({ limiter });
      const slow = new FakeConnection();
      slow.data.tenant = (await tenancy.resolveContext(customer)) ?? undefined;
      slow.join(deliveryRoom(deliveryId));
      limiter.register(slow.id, customer);
      const io = fanoutServer([slow]);
      const frame = (status: string): { deliveryId: string; status: string } => ({
        deliveryId,
        status,
      });

      slow.backlogged(2);
      const first = await fanout.publish(io, deliveryId, 'delivery_status_updated', frame('a'), {
        audience: 'tenant',
      });
      await fanout.publish(io, deliveryId, 'delivery_status_updated', frame('b'), {
        audience: 'tenant',
      });

      expect(first.delivered).toBe(0);
      expect(slow.of('delivery_status_updated')).toEqual([]);
      expect(slow.of('rate_limit_error')).toHaveLength(1);

      slow.backlogged(0);
      const drained = await fanout.publish(io, deliveryId, 'delivery_status_updated', frame('c'), {
        audience: 'tenant',
      });

      expect(drained.delivered).toBe(1);
      expect(slow.of('delivery_status_updated')).toEqual([frame('c')]);
      expect(violations().BACKLOG_EXCEEDED).toBe(2);
    });
  });

  describe('service-account exemptions', () => {
    it('exempts an active whitelisted account from every budget', async () => {
      const serviceAccount = await createUser(UserRole.ADMIN, 'IndexerSvc');
      const limiter = limiterWith({
        maxTopicsPerConnection: 1,
        maxMessagesPerSecond: 1,
        messageBurst: 1,
        maxBacklog: 1,
        exemptUserIds: [serviceAccount.toUpperCase()],
      });
      limiter.register('svc');

      const exempt = limiter.applyTenant('svc', await tenancy.resolveContext(serviceAccount));

      expect(exempt).toBe(true);
      expect(limiter.checkSubscription('svc', 50, 'fleet:x')).toEqual({ allowed: true });
      for (let i = 0; i < 20; i += 1) {
        expect(limiter.consumeMessage('svc', 'join_room')).toEqual({ allowed: true });
      }
      expect(limiter.admitOutbound('svc', 10_000, 'handoff_event')).toEqual({ allowed: true });
      expect(socketMetricsService.getMetrics().rateLimits).toEqual({
        violations: { TOPIC_LIMIT_EXCEEDED: 0, MESSAGE_RATE_EXCEEDED: 0, BACKLOG_EXCEEDED: 0 },
        exemptionsGranted: 1,
      });
      expect((logger.info as jest.Mock).mock.calls.flat().join('\n')).toContain(
        `exemption granted — userId=${serviceAccount}`,
      );
    });

    it('does not exempt a whitelisted account that is suspended', async () => {
      const suspended = await createUser(UserRole.ADMIN, 'Retired', UserStatus.SUSPENDED);
      const limiter = limiterWith({ maxMessagesPerSecond: 1, messageBurst: 1 });
      limiter.register('svc');

      expect(limiter.applyTenant('svc', await tenancy.resolveContext(suspended))).toBe(false);
      limiter.consumeMessage('svc', 'join_room');
      expect(limiter.consumeMessage('svc', 'join_room').allowed).toBe(false);
    });

    it('does not exempt admins who are not whitelisted', async () => {
      const admin = await createUser(UserRole.ADMIN, 'Staff');
      const limiter = limiterWith({ maxTopicsPerConnection: 1 });
      limiter.register('staff');

      expect(limiter.applyTenant('staff', await tenancy.resolveContext(admin))).toBe(false);
      expect(limiter.checkSubscription('staff', 1, 'fleet:x').allowed).toBe(false);
    });

    it('exempts backlogged service accounts at fan-out too', async () => {
      const serviceAccount = await createUser(UserRole.ADMIN, 'Monitor');
      const delivery = await Delivery.create({
        trackingNumber: `TRK-${new Types.ObjectId().toHexString()}`,
        userId: serviceAccount,
        pickup: { address: '1 Marina' },
        dropoff: { address: '2 Marina' },
      });
      const deliveryId = String(delivery._id);
      const limiter = limiterWith({ maxBacklog: 1, exemptUserIds: [serviceAccount] });
      const connection = new FakeConnection();
      const tenant = await tenancy.resolveContext(serviceAccount);
      connection.data.tenant = tenant ?? undefined;
      connection.join(deliveryRoom(deliveryId));
      connection.backlogged(500);
      limiter.register(connection.id);
      limiter.applyTenant(connection.id, tenant);

      const result = await new TenantIsolationService({ limiter }).publish(
        fanoutServer([connection]),
        deliveryId,
        'delivery_status_updated',
        { deliveryId, status: 'funded' },
        { audience: 'tenant' },
      );

      expect(result.delivered).toBe(1);
      expect(connection.of('rate_limit_error')).toEqual([]);
    });
  });

  describe('aggregate metrics', () => {
    it('reports violation counts on GET /api/v1/socket-metrics without per-user data', async () => {
      const limiter = limiterWith({ maxTopicsPerConnection: 1, maxBacklog: 1 });
      limiter.register('s1', new Types.ObjectId().toHexString());
      limiter.checkSubscription('s1', 1, 'fleet:x');
      limiter.admitOutbound('s1', 1, 'handoff_event');
      limiter.admitOutbound('s1', 1, 'handoff_event');

      const app = express();
      app.use('/api/v1/socket-metrics', socketMetricsRoutes);
      const response = await request(app).get('/api/v1/socket-metrics');

      expect(response.status).toBe(200);
      expect(response.body.data.rateLimits).toEqual({
        violations: { TOPIC_LIMIT_EXCEEDED: 1, MESSAGE_RATE_EXCEEDED: 0, BACKLOG_EXCEEDED: 2 },
        exemptionsGranted: 0,
      });
    });

    it('stops tracking a connection once it is released', () => {
      const limiter = limiterWith();
      limiter.register('s1');
      limiter.register('s2');
      limiter.release('s1');

      expect(limiter.size).toBe(1);
    });
  });
});
