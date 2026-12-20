import { Types } from 'mongoose';
import type { RemoteSocket, Server as SocketIOServer } from 'socket.io';
import logger from '../config/logger';
import { IFleet } from '../interfaces/IFleet';
import { UserRole, UserStatus } from '../interfaces/IUser';
import { DeliveryRepository, deliveryRepository } from '../repositories/DeliveryRepository';
import {
  FLEET_OPERATOR_ROLES,
  FleetRepository,
  fleetRepository,
} from '../repositories/FleetRepository';
import { UserRepository, userRepository } from '../repositories/UserRepository';
import { AuditService, auditService } from '../services/auditService';
import { deliveryRoom } from './location.service';
import { pendingOutboundFrames, StreamRateLimiter, streamRateLimiter } from './rateLimit';
import {
  ClientToServerEvents,
  InterServerEvents,
  ServerToClientEvents,
  SocketData,
  TenantContext,
} from './socket.types';

/**
 * Fleet-scoped multi-tenant isolation for realtime event streams.
 *
 * Every frame tied to a delivery is classified into a {@link TenantScope}
 * and filtered per recipient before fan-out:
 *
 *  - Participants (sender, recipient, customer account, assigned driver)
 *    receive their delivery's events.
 *  - Operators (owner, admin or viewer members) of the fleet that employs the
 *    delivery's driver receive the delivery's tenant events on `fleet:<id>`.
 *  - Platform admins may subscribe to any stream. Each such grant is written
 *    to the audit log, and the subscription is refused if that write fails.
 *  - Anything whose scope cannot be resolved is not delivered at all.
 *
 * A driver who works for several fleets makes the owning fleet ambiguous. No
 * fleet receives those deliveries, because guessing would leak one tenant's
 * events to another. The driver still receives them as a participant.
 *
 * The audience is read from the database for every frame, not cached at
 * connect, so a revoked membership stops delivery on the next event. A
 * socket that fails the check is also evicted from the room.
 */

export const FLEET_ROOM_PREFIX = 'fleet:';
const DELIVERY_ROOM_PREFIX = 'delivery:';

export const fleetRoom = (fleetId: string): string => `${FLEET_ROOM_PREFIX}${fleetId}`;

/**
 * Who a frame may reach:
 *  - `participants`: the delivery's own parties (chat and its signals).
 *  - `tenant`: participants plus the owning fleet's operators (status and
 *    handoff events).
 */
export type StreamAudience = 'participants' | 'tenant';

/** Tenant ownership of one delivery, read from the database. */
export interface TenantScope {
  deliveryId: string;
  /** Owning fleet; null when the driver has no fleet or belongs to several. */
  fleetId: string | null;
  participantIds: ReadonlySet<string>;
  /** Owner, admin and viewer members of `fleetId`. Empty when `fleetId` is null. */
  fleetOperatorIds: ReadonlySet<string>;
}

export type AccessGrantBasis = 'participant' | 'fleet_operator' | 'global_admin';

export type AccessDenialReason =
  | 'unauthenticated'
  | 'unknown_scope'
  | 'not_a_member'
  | 'audit_unavailable';

export type AccessDecision =
  | { allowed: true; basis: AccessGrantBasis }
  | { allowed: false; reason: AccessDenialReason };

/** Server events whose frames are tenant-filtered by {@link TenantIsolationService.publish}. */
export type TenantScopedEvent =
  | 'delivery_status_updated'
  | 'handoff_event'
  | 'message'
  | 'typing'
  | 'read_receipt';

export interface PublishOptions {
  audience: StreamAudience;
  /** Skip this socket, e.g. the sender of a typing indicator. */
  exceptSocketId?: string;
}

export interface PublishResult {
  delivered: number;
  withheld: number;
}

type TypedServer = SocketIOServer<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;

/** The slice of the Socket.IO server that fan-out needs. */
export type TenantFanoutServer = Pick<TypedServer, 'in'>;

type RecipientSocket = RemoteSocket<ServerToClientEvents, SocketData>;

type StreamTarget = { kind: 'delivery'; id: string } | { kind: 'fleet'; id: string };

function parseStreamRoom(room: string): StreamTarget | null {
  const match = (prefix: string): string | null =>
    room.startsWith(prefix) && Types.ObjectId.isValid(room.slice(prefix.length))
      ? room.slice(prefix.length)
      : null;

  const deliveryId = match(DELIVERY_ROOM_PREFIX);
  if (deliveryId) return { kind: 'delivery', id: deliveryId };
  const fleetId = match(FLEET_ROOM_PREFIX);
  if (fleetId) return { kind: 'fleet', id: fleetId };
  return null;
}

function operatorIdsOf(fleet: IFleet): Set<string> {
  const operators = new Set<string>([String(fleet.ownerId)]);
  for (const member of fleet.members ?? []) {
    if (FLEET_OPERATOR_ROLES.includes(member.role)) operators.add(String(member.userId));
  }
  return operators;
}

function nonEmptyIds(values: unknown[]): Set<string> {
  return new Set(
    values
      .filter((value) => value !== undefined && value !== null && String(value).length > 0)
      .map(String),
  );
}

export interface TenantIsolationDependencies {
  users?: UserRepository;
  deliveries?: DeliveryRepository;
  fleets?: FleetRepository;
  audit?: AuditService;
  /** Per-connection budgets; the outbound backlog cap is enforced at fan-out. */
  limiter?: StreamRateLimiter;
}

export class TenantIsolationService {
  private readonly users: UserRepository;
  private readonly deliveries: DeliveryRepository;
  private readonly fleets: FleetRepository;
  private readonly audit: AuditService;
  private readonly limiter: StreamRateLimiter;

  /** Tail of the in-flight fan-out chain per delivery; keeps frames in emit order. */
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(dependencies: TenantIsolationDependencies = {}) {
    this.users = dependencies.users ?? userRepository;
    this.deliveries = dependencies.deliveries ?? deliveryRepository;
    this.fleets = dependencies.fleets ?? fleetRepository;
    this.audit = dependencies.audit ?? auditService;
    this.limiter = dependencies.limiter ?? streamRateLimiter;
  }

  /**
   * Resolve a connection's tenant context at connect.
   *
   * @returns null for missing/unknown users and for suspended or banned
   *   accounts. A null context is denied every tenant-scoped stream.
   */
  async resolveContext(userId: string | undefined): Promise<TenantContext | null> {
    if (!userId || !Types.ObjectId.isValid(userId)) return null;

    const user = await this.users.findById(userId, { projection: 'role status' });
    if (!user) {
      logger.warn(`[Tenancy] No tenant context — userId=${userId} not found`);
      return null;
    }
    if (user.status && user.status !== UserStatus.ACTIVE) {
      logger.warn(`[Tenancy] No tenant context — userId=${userId} account is ${user.status}`);
      return null;
    }

    const operated = await this.fleets.findOperatedBy(userId);

    return {
      userId,
      role: user.role,
      isGlobal: user.role === UserRole.ADMIN,
      operatedFleetIds: operated.map((fleet) => String(fleet._id)),
    };
  }

  /**
   * Classify which tenant a delivery's events belong to.
   *
   * @param options.includeFleet - Resolve fleet ownership too. Skipped for
   *   participant-only frames, which never reach fleet operators.
   * @returns null when the delivery does not exist (or is archived). That
   *   unknown scope means the event must not be delivered to anyone.
   */
  async classifyDelivery(
    deliveryId: string,
    options: { includeFleet: boolean } = { includeFleet: true },
  ): Promise<TenantScope | null> {
    if (!Types.ObjectId.isValid(deliveryId)) return null;

    // Archived deliveries are filtered explicitly: the model has no global
    // soft-delete query hook, and an archived delivery has no live tenant.
    const delivery = await this.deliveries.findOne(
      { _id: deliveryId, isDeleted: { $ne: true } },
      { projection: 'sender recipient userId driverId' },
    );
    if (!delivery) return null;

    const scope: TenantScope = {
      deliveryId,
      fleetId: null,
      participantIds: nonEmptyIds([
        delivery.sender,
        delivery.recipient,
        delivery.userId,
        delivery.driverId,
      ]),
      fleetOperatorIds: new Set<string>(),
    };

    if (!options.includeFleet || !delivery.driverId) return scope;

    const employers = await this.fleets.findEmployingDriver(String(delivery.driverId));
    if (employers.length === 1) {
      const [fleet] = employers;
      return { ...scope, fleetId: String(fleet._id), fleetOperatorIds: operatorIdsOf(fleet) };
    }
    if (employers.length > 1) {
      logger.info(
        `[Tenancy] Fleet scope ambiguous — delivery=${deliveryId} driver=${delivery.driverId} ` +
          `works for ${employers.length} fleets; withholding from fleet streams`,
      );
    }
    return scope;
  }

  /** Decide whether a connection may receive a frame. Pure; no I/O. */
  authorize(
    context: TenantContext | null | undefined,
    scope: TenantScope | null,
    audience: StreamAudience,
  ): AccessDecision {
    if (!context) return { allowed: false, reason: 'unauthenticated' };
    if (!scope) return { allowed: false, reason: 'unknown_scope' };
    if (scope.participantIds.has(context.userId)) return { allowed: true, basis: 'participant' };
    if (audience === 'tenant' && scope.fleetOperatorIds.has(context.userId)) {
      return { allowed: true, basis: 'fleet_operator' };
    }
    if (context.isGlobal) return { allowed: true, basis: 'global_admin' };
    return { allowed: false, reason: 'not_a_member' };
  }

  /**
   * Authorize a `join_room` request.
   *
   * Only `delivery:<id>` (participants) and `fleet:<id>` (that fleet's
   * operators) are tenant streams. Any other room name has no known scope and
   * is refused. A grant to a platform admin is audited first; if the audit
   * write fails, the subscription is refused.
   */
  async authorizeSubscription(
    context: TenantContext | null | undefined,
    room: string,
  ): Promise<AccessDecision> {
    const decision = await this.decideSubscription(context, room);

    if (!decision.allowed) {
      logger.warn(
        `[Tenancy] Subscription denied — userId=${context?.userId ?? 'anonymous'} ` +
          `room="${room}" reason=${decision.reason}`,
      );
      return decision;
    }

    if (decision.basis === 'global_admin' && context) {
      const target = parseStreamRoom(room) as StreamTarget;
      try {
        await this.audit.recordStreamAccess({
          actorId: context.userId,
          stream: room,
          targetType: target.kind === 'fleet' ? 'Fleet' : 'Delivery',
          targetId: target.id,
        });
      } catch (error) {
        logger.error(
          `[Tenancy] Admin subscription refused — audit write failed for userId=${context.userId} ` +
            `room="${room}": ${error instanceof Error ? error.message : String(error)}`,
        );
        return { allowed: false, reason: 'audit_unavailable' };
      }
      logger.info(
        `[Tenancy] Admin global access granted — userId=${context.userId} room="${room}"`,
      );
    }

    return decision;
  }

  /**
   * Fan an event out to every connection entitled to it.
   *
   * Recipients come from the delivery room, plus the owning fleet's room for
   * `tenant` frames. Each socket is checked against the scope as it is now.
   * Sockets that fail the check get nothing, are logged, and are removed from
   * those rooms. Frames for the same delivery go out in publish order.
   */
  publish<E extends TenantScopedEvent>(
    io: TenantFanoutServer,
    deliveryId: string,
    event: E,
    payload: Parameters<ServerToClientEvents[E]>[0],
    options: PublishOptions,
  ): Promise<PublishResult> {
    const previous = this.inFlight.get(deliveryId) ?? Promise.resolve();
    const run = previous.then(() => this.fanOut(io, deliveryId, event, payload, options));

    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.inFlight.set(deliveryId, settled);
    void settled.then(() => {
      if (this.inFlight.get(deliveryId) === settled) this.inFlight.delete(deliveryId);
    });

    return run;
  }

  // ─── Private helpers ────────────────────────────────────────────────────────

  private async decideSubscription(
    context: TenantContext | null | undefined,
    room: string,
  ): Promise<AccessDecision> {
    if (!context) return { allowed: false, reason: 'unauthenticated' };

    const target = parseStreamRoom(room);
    if (!target) return { allowed: false, reason: 'unknown_scope' };

    if (target.kind === 'delivery') {
      const scope = await this.classifyDelivery(target.id, { includeFleet: false });
      return this.authorize(context, scope, 'participants');
    }

    const fleet = await this.fleets.findActiveById(target.id);
    if (!fleet) return { allowed: false, reason: 'unknown_scope' };
    if (operatorIdsOf(fleet).has(context.userId)) return { allowed: true, basis: 'fleet_operator' };
    if (context.isGlobal) return { allowed: true, basis: 'global_admin' };
    return { allowed: false, reason: 'not_a_member' };
  }

  private async fanOut<E extends TenantScopedEvent>(
    io: TenantFanoutServer,
    deliveryId: string,
    event: E,
    payload: Parameters<ServerToClientEvents[E]>[0],
    options: PublishOptions,
  ): Promise<PublishResult> {
    const result: PublishResult = { delivered: 0, withheld: 0 };

    const scope = await this.classifyDelivery(deliveryId, {
      includeFleet: options.audience === 'tenant',
    });
    if (!scope) {
      logger.warn(
        `[Tenancy] Dropped ${event} — delivery=${deliveryId} has no resolvable tenant scope`,
      );
      return result;
    }

    const rooms = [deliveryRoom(deliveryId)];
    if (options.audience === 'tenant' && scope.fleetId) rooms.push(fleetRoom(scope.fleetId));

    const recipients: RecipientSocket[] = await io.in(rooms).fetchSockets();

    for (const socket of recipients) {
      if (socket.id === options.exceptSocketId) continue;

      const decision = this.authorize(socket.data.tenant, scope, options.audience);
      if (decision.allowed) {
        // Entitled, but a slow consumer over its backlog misses this frame
        // (recoverable via replay_request) instead of growing server memory.
        const admission = this.limiter.admitOutbound(
          socket.id,
          pendingOutboundFrames(socket),
          event,
        );
        if (!admission.allowed) {
          if (admission.notify) socket.emit('rate_limit_error', admission.error);
          continue;
        }
        (socket.emit as (ev: E, data: typeof payload) => boolean)(event, payload);
        result.delivered += 1;
        continue;
      }

      result.withheld += 1;
      logger.warn(
        `[Tenancy] Withheld ${event} — delivery=${deliveryId} socketId=${socket.id} ` +
          `userId=${socket.data.tenant?.userId ?? 'anonymous'} reason=${decision.reason}`,
      );
      // Membership no longer holds; stop room-wide broadcasts reaching it too.
      for (const room of rooms) {
        if (socket.rooms.has(room)) socket.leave(room);
      }
    }

    return result;
  }
}

/** Singleton instance shared across the sockets layer. */
export const tenantIsolationService = new TenantIsolationService();
