/**
 * Fleet-scoped multi-tenant isolation on event streams (#406).
 *
 * Real: MongoDB (in-memory) holding users, fleets, deliveries and the audit
 * log; the repositories; TenantIsolationService.
 *
 * Stand-in: the Socket.IO room registry. `RoomRegistry` implements the one
 * server call fan-out makes (`io.in(rooms).fetchSockets()`), so tests can
 * place connections in rooms, including rooms they should never have been
 * in, and see exactly which frames each connection receives.
 */
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

jest.mock('../../../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

import logger from '../../../src/config/logger';
import { UserRole, UserStatus } from '../../../src/interfaces/IUser';
import AuditLog from '../../../src/models/AuditLog';
import Delivery from '../../../src/models/Delivery';
import Fleet from '../../../src/models/Fleet';
import User from '../../../src/models/User';
import { auditService, GLOBAL_STREAM_ACCESS_ACTION } from '../../../src/services/auditService';
import { deliveryRoom } from '../../../src/sockets/location.service';
import {
  fleetRoom,
  TenantFanoutServer,
  TenantIsolationService,
} from '../../../src/sockets/multiTenancy';
import {
  DeliveryStatusUpdatedPayload,
  SocketData,
  TenantContext,
} from '../../../src/sockets/socket.types';

// ─── Transport stand-in ──────────────────────────────────────────────────────

interface ReceivedFrame {
  event: string;
  payload: unknown;
}

class FakeConnection {
  readonly id = `socket-${new Types.ObjectId().toHexString()}`;
  readonly rooms = new Set<string>([this.id]);
  readonly received: ReceivedFrame[] = [];
  readonly data: SocketData = { connectedAt: Date.now() };

  emit(event: string, payload: unknown): boolean {
    this.received.push({ event, payload });
    return true;
  }

  join(room: string): void {
    this.rooms.add(room);
  }

  leave(room: string): void {
    this.rooms.delete(room);
  }

  framesOf(event: string): unknown[] {
    return this.received.filter((f) => f.event === event).map((f) => f.payload);
  }
}

class RoomRegistry {
  private readonly connections: FakeConnection[] = [];

  readonly io = {
    in: (rooms: string | string[]) => ({
      fetchSockets: async (): Promise<FakeConnection[]> => {
        const wanted = Array.isArray(rooms) ? rooms : [rooms];
        return this.connections.filter((c) => wanted.some((room) => c.rooms.has(room)));
      },
    }),
  } as unknown as TenantFanoutServer;

  add(connection: FakeConnection): FakeConnection {
    this.connections.push(connection);
    return connection;
  }
}

// ─── Fixtures ────────────────────────────────────────────────────────────────

const service = new TenantIsolationService();

let registry: RoomRegistry;

/** Mirrors connectionHandler: resolve the tenant, then auto-join operated fleets. */
async function connect(userId: string | undefined): Promise<FakeConnection> {
  const connection = registry.add(new FakeConnection());
  const tenant = await service.resolveContext(userId);
  if (tenant) {
    connection.data.tenant = tenant;
    connection.data.userId = tenant.userId;
    tenant.operatedFleetIds.forEach((fleetId) => connection.join(fleetRoom(fleetId)));
  }
  return connection;
}

/** Mirrors connectionHandler's `join_room`: join only when authorised. */
async function subscribe(connection: FakeConnection, room: string): Promise<boolean> {
  const decision = await service.authorizeSubscription(connection.data.tenant, room);
  if (decision.allowed) connection.join(room);
  return decision.allowed;
}

function statusFrame(deliveryId: string, status: string): DeliveryStatusUpdatedPayload {
  return { deliveryId, status, occurredAt: new Date().toISOString() };
}

async function createUser(role: UserRole, label: string, status?: UserStatus): Promise<string> {
  const user = await User.create({
    firstName: label,
    lastName: 'Tenant',
    email: `${label.toLowerCase()}.${new Types.ObjectId().toHexString()}@swiftchain.test`,
    password: 'hashed_password',
    role,
    ...(status ? { status } : {}),
  });
  return String(user._id);
}

function treasuryAddress(): string {
  return `G${new Types.ObjectId().toHexString().toUpperCase()}`.padEnd(56, 'A');
}

async function createFleet(
  ownerId: string,
  name: string,
  members: Array<{ userId: string; role: 'admin' | 'driver' | 'viewer' }>,
  extra: { drivers?: string[]; isActive?: boolean } = {},
): Promise<string> {
  const fleet = await Fleet.create({
    name,
    ownerId,
    treasuryAddress: treasuryAddress(),
    businessMetadata: { companyName: `${name} Logistics`, contactEmail: 'ops@fleet.test' },
    members: members.map((m) => ({ userId: m.userId, role: m.role })),
    drivers: extra.drivers ?? [],
    isActive: extra.isActive ?? true,
  });
  return String(fleet._id);
}

async function createDelivery(driverId: string | undefined, customerId: string): Promise<string> {
  const delivery = await Delivery.create({
    trackingNumber: `TRK-${new Types.ObjectId().toHexString()}`,
    userId: customerId,
    driverId,
    pickup: { address: '1 Broad Street, Lagos' },
    dropoff: { address: '9 Allen Avenue, Ikeja' },
  });
  return String(delivery._id);
}

function warnedWith(fragment: string): boolean {
  return (logger.warn as jest.Mock).mock.calls.some(([message]) =>
    String(message).includes(fragment),
  );
}

// ─── Suite ───────────────────────────────────────────────────────────────────

describe('Fleet-scoped multi-tenant isolation on event streams (#406)', () => {
  let mongod: MongoMemoryServer;

  // Tenant A: fleet A operated by ownerA (+ viewerA), with drivers driverA,
  // legacyDriver (old `drivers` array) and sharedDriver.
  // Tenant B: fleet B operated by ownerB, with driverB and sharedDriver.
  let admin: string;
  let ownerA: string;
  let viewerA: string;
  let ownerB: string;
  let driverA: string;
  let driverB: string;
  let legacyDriver: string;
  let sharedDriver: string;
  let unaffiliatedDriver: string;
  let customer: string;
  let stranger: string;
  let fleetA: string;
  let fleetB: string;
  let retiredFleet: string;
  let deliveryA: string;
  let deliveryB: string;
  let legacyDelivery: string;
  let sharedDelivery: string;
  let unaffiliatedDelivery: string;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    registry = new RoomRegistry();

    [
      admin,
      ownerA,
      viewerA,
      ownerB,
      driverA,
      driverB,
      legacyDriver,
      sharedDriver,
      unaffiliatedDriver,
      customer,
      stranger,
    ] = await Promise.all([
      createUser(UserRole.ADMIN, 'Admin'),
      createUser(UserRole.ENTERPRISE, 'OwnerA'),
      createUser(UserRole.USER, 'ViewerA'),
      createUser(UserRole.ENTERPRISE, 'OwnerB'),
      createUser(UserRole.DRIVER, 'DriverA'),
      createUser(UserRole.DRIVER, 'DriverB'),
      createUser(UserRole.DRIVER, 'LegacyDriver'),
      createUser(UserRole.DRIVER, 'SharedDriver'),
      createUser(UserRole.DRIVER, 'Unaffiliated'),
      createUser(UserRole.USER, 'Customer'),
      createUser(UserRole.USER, 'Stranger'),
    ]);

    fleetA = await createFleet(
      ownerA,
      'Alpha',
      [
        { userId: viewerA, role: 'viewer' },
        { userId: driverA, role: 'driver' },
        { userId: sharedDriver, role: 'driver' },
      ],
      { drivers: [legacyDriver] },
    );
    fleetB = await createFleet(ownerB, 'Bravo', [
      { userId: driverB, role: 'driver' },
      { userId: sharedDriver, role: 'driver' },
    ]);
    retiredFleet = await createFleet(ownerA, 'Retired', [], { isActive: false });

    [deliveryA, deliveryB, legacyDelivery, sharedDelivery, unaffiliatedDelivery] =
      await Promise.all([
        createDelivery(driverA, customer),
        createDelivery(driverB, customer),
        createDelivery(legacyDriver, customer),
        createDelivery(sharedDriver, customer),
        createDelivery(unaffiliatedDriver, customer),
      ]);
  });

  afterEach(async () => {
    await Promise.all([
      User.deleteMany({}),
      Fleet.deleteMany({}),
      Delivery.deleteMany({}),
      AuditLog.deleteMany({}),
    ]);
  });

  describe('tenant context resolved at connect', () => {
    it('gives a fleet owner their active fleets only and joins those streams', async () => {
      const connection = await connect(ownerA);

      expect(connection.data.tenant).toEqual<TenantContext>({
        userId: ownerA,
        role: UserRole.ENTERPRISE,
        isGlobal: false,
        operatedFleetIds: [fleetA],
      });
      expect(connection.rooms.has(fleetRoom(fleetA))).toBe(true);
      expect(connection.rooms.has(fleetRoom(retiredFleet))).toBe(false);
    });

    it('treats viewer members as operators but drivers as non-operators', async () => {
      const viewer = await connect(viewerA);
      const driver = await connect(sharedDriver);

      expect(viewer.data.tenant?.operatedFleetIds).toEqual([fleetA]);
      expect(driver.data.tenant?.operatedFleetIds).toEqual([]);
    });

    it('marks platform admins as global', async () => {
      expect((await connect(admin)).data.tenant?.isGlobal).toBe(true);
    });

    it('resolves no tenant for anonymous, unknown or suspended users', async () => {
      const suspended = await createUser(UserRole.ENTERPRISE, 'Suspended', UserStatus.SUSPENDED);

      await expect(service.resolveContext(undefined)).resolves.toBeNull();
      await expect(service.resolveContext('not-an-id')).resolves.toBeNull();
      await expect(service.resolveContext(new Types.ObjectId().toHexString())).resolves.toBeNull();
      await expect(service.resolveContext(suspended)).resolves.toBeNull();
    });
  });

  describe('event scope classification', () => {
    it("attributes a delivery to its driver's fleet with that fleet's operators", async () => {
      const scope = await service.classifyDelivery(deliveryA);

      expect(scope?.fleetId).toBe(fleetA);
      expect([...(scope?.fleetOperatorIds ?? [])].sort()).toEqual([ownerA, viewerA].sort());
      expect(scope?.participantIds.has(customer)).toBe(true);
      expect(scope?.participantIds.has(driverA)).toBe(true);
    });

    it('honours legacy `drivers` array membership', async () => {
      expect((await service.classifyDelivery(legacyDelivery))?.fleetId).toBe(fleetA);
    });

    it('leaves a driver-at-multiple-fleets delivery with no fleet scope', async () => {
      const scope = await service.classifyDelivery(sharedDelivery);

      expect(scope?.fleetId).toBeNull();
      expect(scope?.fleetOperatorIds.size).toBe(0);
      expect(scope?.participantIds.has(sharedDriver)).toBe(true);
    });

    it('leaves a delivery whose driver has no fleet with no fleet scope', async () => {
      expect((await service.classifyDelivery(unaffiliatedDelivery))?.fleetId).toBeNull();
    });

    it('returns no scope for unknown, malformed or archived deliveries', async () => {
      const archived = await Delivery.findById(deliveryA);
      await archived?.softDelete(admin);

      await expect(service.classifyDelivery('delivery-a')).resolves.toBeNull();
      await expect(
        service.classifyDelivery(new Types.ObjectId().toHexString()),
      ).resolves.toBeNull();
      await expect(service.classifyDelivery(deliveryA)).resolves.toBeNull();
    });
  });

  describe('fan-out isolation', () => {
    it('delivers a fleet event to its own tenant only', async () => {
      const operatorA = await connect(ownerA);
      const viewer = await connect(viewerA);
      const operatorB = await connect(ownerB);
      const party = await connect(customer);
      const driver = await connect(driverA);
      await subscribe(party, deliveryRoom(deliveryA));
      await subscribe(driver, deliveryRoom(deliveryA));

      const result = await service.publish(
        registry.io,
        deliveryA,
        'delivery_status_updated',
        statusFrame(deliveryA, 'in_progress'),
        { audience: 'tenant' },
      );

      expect(result).toEqual({ delivered: 4, withheld: 0 });
      for (const recipient of [operatorA, viewer, party, driver]) {
        expect(recipient.framesOf('delivery_status_updated')).toHaveLength(1);
      }
      expect(operatorB.received).toEqual([]);
    });

    it('never delivers a cross-fleet event, even to a socket smuggled into the rooms', async () => {
      const operatorA = await connect(ownerA);
      const operatorB = await connect(ownerB);
      // Bypass join authorisation, as a stale or tampered membership would.
      operatorA.join(fleetRoom(fleetB));
      operatorA.join(deliveryRoom(deliveryB));

      const result = await service.publish(
        registry.io,
        deliveryB,
        'handoff_event',
        {
          deliveryId: deliveryB,
          event: 'handoff.verified',
          outcome: 'verified',
          occurredAt: new Date().toISOString(),
        },
        { audience: 'tenant' },
      );

      expect(operatorB.framesOf('handoff_event')).toHaveLength(1);
      expect(operatorA.received).toEqual([]);
      expect(result).toEqual({ delivered: 1, withheld: 1 });
      expect(operatorA.rooms.has(fleetRoom(fleetB))).toBe(false);
      expect(operatorA.rooms.has(deliveryRoom(deliveryB))).toBe(false);
      expect(warnedWith(`userId=${ownerA} reason=not_a_member`)).toBe(true);
    });

    it('withholds a shared driver’s deliveries from every fleet but not from the driver', async () => {
      const operatorA = await connect(ownerA);
      const operatorB = await connect(ownerB);
      const driver = await connect(sharedDriver);
      await subscribe(driver, deliveryRoom(sharedDelivery));

      await service.publish(
        registry.io,
        sharedDelivery,
        'delivery_status_updated',
        statusFrame(sharedDelivery, 'assigned'),
        { audience: 'tenant' },
      );

      expect(driver.framesOf('delivery_status_updated')).toHaveLength(1);
      expect(operatorA.received).toEqual([]);
      expect(operatorB.received).toEqual([]);
    });

    it('drops events whose tenant scope is unknown', async () => {
      const ghostDelivery = new Types.ObjectId().toHexString();
      const admins = await connect(admin);
      admins.join(deliveryRoom(ghostDelivery));

      const result = await service.publish(
        registry.io,
        ghostDelivery,
        'delivery_status_updated',
        statusFrame(ghostDelivery, 'completed'),
        { audience: 'tenant' },
      );

      expect(result).toEqual({ delivered: 0, withheld: 0 });
      expect(admins.received).toEqual([]);
      expect(warnedWith(`delivery=${ghostDelivery} has no resolvable tenant scope`)).toBe(true);
    });

    it('applies a revoked fleet membership on the very next frame', async () => {
      const viewer = await connect(viewerA);
      await service.publish(
        registry.io,
        deliveryA,
        'delivery_status_updated',
        statusFrame(deliveryA, 'assigned'),
        { audience: 'tenant' },
      );

      await Fleet.updateOne({ _id: fleetA }, { $pull: { members: { userId: viewerA } } });
      const result = await service.publish(
        registry.io,
        deliveryA,
        'delivery_status_updated',
        statusFrame(deliveryA, 'in_progress'),
        { audience: 'tenant' },
      );

      expect(viewer.framesOf('delivery_status_updated')).toHaveLength(1);
      expect(result.withheld).toBe(1);
      expect(viewer.rooms.has(fleetRoom(fleetA))).toBe(false);
    });

    it('keeps participant-only frames (chat) away from fleet operators', async () => {
      const operatorA = await connect(ownerA);
      const party = await connect(customer);
      const driver = await connect(driverA);
      operatorA.join(deliveryRoom(deliveryA));
      await subscribe(party, deliveryRoom(deliveryA));
      await subscribe(driver, deliveryRoom(deliveryA));

      await service.publish(
        registry.io,
        deliveryA,
        'typing',
        { deliveryId: deliveryA, userId: driverA, isTyping: true },
        { audience: 'participants', exceptSocketId: driver.id },
      );

      expect(party.framesOf('typing')).toHaveLength(1);
      expect(driver.received).toEqual([]);
      expect(operatorA.received).toEqual([]);
      expect(operatorA.rooms.has(deliveryRoom(deliveryA))).toBe(false);
    });

    it('withholds frames from sockets without a tenant context', async () => {
      const anonymous = await connect(undefined);
      anonymous.join(deliveryRoom(deliveryA));

      const result = await service.publish(
        registry.io,
        deliveryA,
        'delivery_status_updated',
        statusFrame(deliveryA, 'funded'),
        { audience: 'tenant' },
      );

      expect(anonymous.received).toEqual([]);
      expect(result.withheld).toBe(1);
      expect(warnedWith('reason=unauthenticated')).toBe(true);
    });

    it('preserves publish order per delivery despite async scope checks', async () => {
      const operatorA = await connect(ownerA);
      const statuses = ['funded', 'assigned', 'in_progress', 'completed'];

      await Promise.all(
        statuses.map((status) =>
          service.publish(
            registry.io,
            deliveryA,
            'delivery_status_updated',
            statusFrame(deliveryA, status),
            { audience: 'tenant' },
          ),
        ),
      );

      expect(
        operatorA
          .framesOf('delivery_status_updated')
          .map((f) => (f as DeliveryStatusUpdatedPayload).status),
      ).toEqual(statuses);
    });
  });

  describe('subscription RBAC', () => {
    it('admits delivery participants and denies everyone else, with logs', async () => {
      const party = await connect(customer);
      const operatorA = await connect(ownerA);
      const outsider = await connect(stranger);

      await expect(subscribe(party, deliveryRoom(deliveryA))).resolves.toBe(true);
      // Fleet operators follow their fleet stream, not individual delivery rooms.
      await expect(subscribe(operatorA, deliveryRoom(deliveryA))).resolves.toBe(false);
      await expect(subscribe(outsider, deliveryRoom(deliveryA))).resolves.toBe(false);

      expect(
        warnedWith(`userId=${stranger} room="${deliveryRoom(deliveryA)}" reason=not_a_member`),
      ).toBe(true);
    });

    it('admits fleet operators to their own fleet stream only', async () => {
      const operatorA = await connect(ownerA);
      const viewer = await connect(viewerA);
      const driver = await connect(driverA);

      await expect(subscribe(viewer, fleetRoom(fleetA))).resolves.toBe(true);
      await expect(subscribe(operatorA, fleetRoom(fleetB))).resolves.toBe(false);
      await expect(subscribe(driver, fleetRoom(fleetA))).resolves.toBe(false);
      await expect(subscribe(operatorA, fleetRoom(retiredFleet))).resolves.toBe(false);

      expect(warnedWith(`room="${fleetRoom(retiredFleet)}" reason=unknown_scope`)).toBe(true);
    });

    it('grants admins global access and audits every grant', async () => {
      const staff = await connect(admin);

      await expect(subscribe(staff, fleetRoom(fleetB))).resolves.toBe(true);
      await expect(subscribe(staff, deliveryRoom(deliveryA))).resolves.toBe(true);

      const entries = await AuditLog.find({ action: GLOBAL_STREAM_ACCESS_ACTION })
        .sort({ createdAt: 1 })
        .lean();
      expect(
        entries.map((e) => ({
          actor: String(e.actor),
          targetType: e.targetType,
          targetId: String(e.targetId),
        })),
      ).toEqual([
        { actor: admin, targetType: 'Fleet', targetId: fleetB },
        { actor: admin, targetType: 'Delivery', targetId: deliveryA },
      ]);
    });

    it('does not audit admins acting as an ordinary participant', async () => {
      const adminCustomerDelivery = await createDelivery(driverA, admin);
      const staff = await connect(admin);

      await expect(subscribe(staff, deliveryRoom(adminCustomerDelivery))).resolves.toBe(true);
      await expect(AuditLog.countDocuments()).resolves.toBe(0);
    });

    it('refuses an admin grant that cannot be audited', async () => {
      const staff = await connect(admin);
      const spy = jest
        .spyOn(auditService, 'recordStreamAccess')
        .mockRejectedValueOnce(new Error('audit store unavailable'));

      try {
        await expect(
          service.authorizeSubscription(staff.data.tenant, fleetRoom(fleetA)),
        ).resolves.toEqual({ allowed: false, reason: 'audit_unavailable' });
      } finally {
        spy.mockRestore();
      }
    });

    it.each(['lobby', 'fleet:not-an-id', 'delivery:xyz', `user:${new Types.ObjectId()}`])(
      'treats room "%s" as an unknown scope',
      async (room) => {
        const staff = await connect(admin);

        await expect(service.authorizeSubscription(staff.data.tenant, room)).resolves.toEqual({
          allowed: false,
          reason: 'unknown_scope',
        });
      },
    );

    it('denies every stream to a connection without a tenant context', async () => {
      await expect(
        service.authorizeSubscription(undefined, deliveryRoom(deliveryA)),
      ).resolves.toEqual({ allowed: false, reason: 'unauthenticated' });
    });
  });
});
