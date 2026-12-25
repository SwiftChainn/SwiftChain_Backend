import { registerEventFeed } from './eventFeedHandler';
import { Server as SocketIOServer } from 'socket.io';
import { Server as HttpServer } from 'http';
import env from '../config/env';
import logger from '../config/logger';
import { socketService } from './socket.service';
import { registerSyncHandler } from './syncHandler';
import { registerLocationHandler } from './locationHandler';
import { registerReplayHandler } from './replayHandler';
import { messageQueueService } from './messageQueue';
import socketMetricsService from '../services/socketMetricsService';
import { eventFeedService } from '../services/eventFeedService';
import {
  PongPayload,
  ServerToClientEvents,
  ClientToServerEvents,
  InterServerEvents,
  SocketData,
  TypedSocket,
  DeliveryStatusUpdatedPayload,
  EscrowLifecycleSocketPayload,
  HandoffEventPayload,
  ChatMessagePayload,
  TypingPayload,
  ReadReceiptPayload,
} from './socket.types';
import { chatMessageService, InvalidChatMessageError } from './chatMessage.service';
import {
  AccessDenialReason,
  fleetRoom,
  PublishOptions,
  TenantScopedEvent,
  tenantIsolationService,
} from './multiTenancy';
import { createInboundRateLimiter, joinedTopicCount, streamRateLimiter } from './rateLimit';
import { ADMIN_INDEXER_ROOM, AdminJoinDenialReason, adminChannel } from './adminChannel';
import jwt from 'jsonwebtoken';

const NOTIFICATION_ROOM_PREFIX = 'notifications:';

export const notificationRoom = (userId: string): string => `${NOTIFICATION_ROOM_PREFIX}${userId}`;

/** Client-facing explanation for a refused `join_room`. */
const JOIN_DENIAL_MESSAGES: Record<AccessDenialReason | AdminJoinDenialReason, string> = {
  unauthenticated: 'Authentication required',
  unknown_scope: 'Unknown or unavailable stream',
  not_a_member: 'Not a member of this stream',
  not_admin: 'Admin role required',
  audit_unavailable: 'Unable to join room',
};

/**
 * Tenant-filtered fan-out of a delivery-scoped frame (see `multiTenancy.ts`).
 * Fire-and-forget: a fan-out failure is logged and never fails the caller.
 */
function publishScoped<E extends TenantScopedEvent>(
  io: TypedServer,
  deliveryId: string,
  event: E,
  payload: Parameters<ServerToClientEvents[E]>[0],
  options: PublishOptions,
): void {
  tenantIsolationService.publish(io, deliveryId, event, payload, options).catch((err: unknown) => {
    logger.error(
      `[Socket] ${event} fan-out failed for delivery=${deliveryId}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  });
}

/**
 * The live server instance, captured by {@link initializeSocketServer} and
 * cleared by {@link shutdownSocketServer}. Module-level state is safe here:
 * a Node.js process runs one Socket.IO server (see the module doc above).
 */
let liveServer: TypedServer | null = null;

/**
 * Typed Socket.IO server alias used throughout the sockets layer.
 */
export type TypedServer = SocketIOServer<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;

/**
 * Create and configure a typed Socket.IO server attached to the given
 * HTTP server.
 *
 * Responsibilities (controller layer):
 *   - Attach Socket.IO to the HTTP server with CORS config.
 *   - Register per-socket event handlers.
 *   - Delegate business logic to SocketService.
 *   - Start the health-check loop.
 *
 * @param httpServer - The Node.js HTTP server returned by `app.listen`.
 * @returns           The configured Socket.IO server instance.
 */
export function initializeSocketServer(httpServer: HttpServer): TypedServer {
  const io: TypedServer = new SocketIOServer(httpServer, {
    cors: {
      origin: env.CORS_ORIGIN,
      methods: ['GET', 'POST'],
      credentials: true,
    },
    // Use Socket.IO's built-in transport-level ping/pong as a fallback
    pingTimeout: env.SOCKET_PING_TIMEOUT_MS,
    pingInterval: env.SOCKET_PING_INTERVAL_MS,
    // Allow only websocket transport in production for efficiency
    transports: env.NODE_ENV === 'production' ? ['websocket'] : ['websocket', 'polling'],
  });

  io.use((socket, next) => {
    const token = extractHandshakeToken(socket);
    if (!token?.startsWith('sst1.')) {
      next();
      return;
    }

    void socketSubscriptionTokenService
      .verifyConnectionToken(token)
      .then((claims) => {
        socket.data.userId = claims.userId;
        socket.data.token = token;
        socket.data.tokenExp = claims.exp * 1000;
        socket.data.subscriptionScope = {
          tokenId: claims.jti,
          topics: claims.topics,
          rooms: claims.rooms,
        };
        next();
      })
      .catch((error: unknown) => {
        const code =
          error instanceof SocketSubscriptionTokenError
            ? error.code
            : 'SUBSCRIPTION_TOKEN_INVALID';
        next(new Error(code));
      });
  });

  // ─── Per-connection setup ──────────────────────────────────────────────────
  registerEventFeed(io);
  io.on('connection', (socket: TypedSocket) => {
    // Record connection in metrics
    socketMetricsService.recordConnection();

    // Extract authentication info from handshake
    const { userId, tokenExp } = extractAuthInfo(socket);
    socket.data.token = extractHandshakeToken(socket);

    // Store auth data on socket data
    socket.data.connectedAt = Date.now();
    if (userId) socket.data.userId = userId;
    if (tokenExp) socket.data.tokenExp = tokenExp;

    // Register the connection in the service layer with token expiration
    socketService.registerConnection(socket, userId, tokenExp);

    // ── per-connection budgets ───────────────────────────────────────────────
    // The message-rate check runs on every inbound packet before any handler.
    streamRateLimiter.register(socket.id, userId);
    socket.use(createInboundRateLimiter(socket, streamRateLimiter));

    // ── tenant context ───────────────────────────────────────────────────────
    // Resolved once from the database; room joins wait on it so nothing is
    // authorised before we know who the connection belongs to.
    const tenantReady = tenantIsolationService
      .resolveContext(userId)
      .then((tenant) => {
        if (!tenant) return null;
        socket.data.tenant = tenant;
        streamRateLimiter.applyTenant(socket.id, tenant);
        for (const fleetId of tenant.operatedFleetIds) {
          const room = fleetRoom(fleetId);
          const budget = streamRateLimiter.checkSubscription(
            socket.id,
            joinedTopicCount(socket),
            room,
          );
          if (!budget.allowed) {
            socket.emit('rate_limit_error', budget.error);
            break;
          }
          socket.join(room);
          socketService.trackRoomJoin(socket.id, room);
        }
        return tenant;
      })
      .catch((err: unknown) => {
        logger.error(
          `[Socket] Tenant context resolution failed for socketId=${socket.id}: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
        return null;
      });

    // ── offline sync handler ─────────────────────────────────────────────────
    registerSyncHandler(socket);

    // ── real-time location broadcast handler ─────────────────────────────────
    registerLocationHandler(io, socket);

    // ── reconnect replay of missed delivery events ───────────────────────────
    registerReplayHandler(socket);

    // ── token refresh handler ─────────────────────────────────────────────────────
    socket.on('refresh_token', (payload: { token: string }) => {
      if (socket.data.subscriptionScope) {
        socket.emit('subscription_error', {
          code: 'SUBSCRIPTION_SCOPE_DENIED',
          message: 'Rotate this subscription token and reconnect.',
        });
        return;
      }
      const token = payload?.token;
      if (!token) {
        logger.warn(`[Socket] refresh_token missing token – socketId=${socket.id}`);
        socket.emit('auth_expired');
        socket.disconnect(true);
        return;
      }
      try {
        const rawToken = token.startsWith('Bearer ') ? token.slice(7) : token;
        const decoded = jwt.verify(rawToken, env.JWT_SECRET) as { userId?: string; exp?: number };
        socket.data.token = rawToken;
        if (typeof decoded.userId === 'string') socket.data.userId = decoded.userId;
        const newExp = typeof decoded.exp === 'number' ? decoded.exp * 1000 : undefined;
        if (newExp) {
          socket.data.tokenExp = newExp;
          socketService.updateTokenExpiration(socket.id, newExp);
          logger.info(`[Socket] Token refreshed for socketId=${socket.id}`);
        }
      } catch (err) {
        logger.warn(
          `Token refresh verification failed for socket ${socket.id}: ${(err as Error).message}`,
        );
        socket.emit('auth_expired');
        socket.disconnect(true);
      }
    });

    // ── pong handler ────────────────────────────────────────────────────────
    socket.on('pong', (payload: PongPayload) => {
      socketService.handlePong(socket, payload);
      if (typeof payload?.latency === 'number') {
        backpressureManager.recordLatency(socket.id, payload.latency, (buffered) => {
          socket.emit(buffered.eventName as ContractSocketEventName, buffered.payload as never);
        });
      }
    });

    // ── topic-based subscribe/unsubscribe (#402) ─────────────────────────────
    socket.on(
      'subscribe',
      (payload: TopicSubscribePayload, ack?: (res: TopicSubscriptionAck) => void) => {
        const result = topicSubscriptionManager.subscribe(socket.id, payload);
        socket.emit('subscribe_ack', result);
        if (typeof ack === 'function') {
          ack(result);
        }
      },
    );

    socket.on(
      'unsubscribe',
      (payload: TopicSubscribePayload, ack?: (res: TopicSubscriptionAck) => void) => {
        const result = topicSubscriptionManager.unsubscribe(socket.id, payload);
        socket.emit('unsubscribe_ack', result);
        if (typeof ack === 'function') {
          ack(result);
        }
      },
    );

    // ── cursor-based event feed resume (#404) ────────────────────────────────
    socket.on(
      'feed:resume',
      async (
        payload: { cursor: string; limit?: number },
        ack?: (res: ReplayFromCursorResult) => void,
      ) => {
        const result = await replayCursorForSocket(socket, payload?.cursor, payload?.limit);
        if (typeof ack === 'function') {
          ack(result);
        }
      },
    );

    // ── room join tracking ───────────────────────────────────────────────────
    socket.on('join_room', async (room: string) => {
      if (typeof room !== 'string' || room.trim() === '') return;
      const scope = socket.data.subscriptionScope;
      if (scope && (parseDeliveryRoom(room) === null || !scope.rooms.includes(room))) {
        socket.emit('subscription_error', {
          code: 'SUBSCRIPTION_SCOPE_DENIED',
          message: 'The token is not authorized for this room.',
        });
        return;
      }

      // Only known streams can be joined (delivery/fleet tenant rooms and the
      // admin channel); unknown names are refused (no leak).
      const deliveryId = parseDeliveryRoom(room) ?? undefined;
      try {
        const tenant = await tenantReady;
        // The admin live channel has its own gate: a fresh DB role check plus an audit entry.
        const decision =
          room === ADMIN_INDEXER_ROOM
            ? await adminChannel.authorizeJoin(socket.data.userId)
            : await tenantIsolationService.authorizeSubscription(tenant, room);
        if (!decision.allowed) {
          socket.emit('chat_error', {
            event: 'join_room',
            message: JOIN_DENIAL_MESSAGES[decision.reason],
            deliveryId,
          });
          return;
        }
      } catch (err) {
        logger.error(`[Socket] join_room check failed room="${room}": ${(err as Error).message}`);
        socket.emit('chat_error', {
          event: 'join_room',
          message: 'Unable to join room',
          deliveryId,
        });
        return;
      }

      // Topic budget, checked synchronously right before the join so that
      // concurrent join_room requests cannot overshoot it. Re-joins are free.
      if (!socket.rooms.has(room)) {
        const budget = streamRateLimiter.checkSubscription(
          socket.id,
          joinedTopicCount(socket),
          room,
        );
        if (!budget.allowed) {
          socket.emit('rate_limit_error', budget.error);
          return;
        }
      }

      socket.join(room);
      if (!scope && deliveryId !== null) {
        for (const topic of SOCKET_EVENT_TOPICS) {
          socket.join(deliveryTopicRoom(deliveryId, topic));
        }
      }
      socketService.trackRoomJoin(socket.id, room);
      logger.info(`[Socket] id=${socket.id} joined room="${room}"`);

      // Give a newly joined admin the current picture instead of a blank dashboard.
      if (room === ADMIN_INDEXER_ROOM) adminChannel.sendSnapshot(socket);
    });

    socket.on('join_topic', (payload) => {
      const room = payload?.room;
      const topic = payload?.topic;
      const deliveryId = typeof room === 'string' ? parseDeliveryRoom(room) : null;
      if (
        deliveryId === null ||
        !SOCKET_EVENT_TOPICS.includes(topic) ||
        !socket.rooms.has(room)
      ) {
        socket.emit('subscription_error', {
          code: 'SUBSCRIPTION_ROOM_REQUIRED',
          message: 'Join an authorized delivery room before subscribing to a topic.',
        });
        return;
      }

      const scope = socket.data.subscriptionScope;
      if (scope && !isSubscriptionTopicAllowed(scope, room, topic)) {
        socket.emit('subscription_error', {
          code: 'SUBSCRIPTION_SCOPE_DENIED',
          message: 'The token is not authorized for this topic or room.',
        });
        return;
      }

      socket.join(deliveryTopicRoom(deliveryId, topic));
    });

    // ── delivery-scoped chat ─────────────────────────────────────────────────
    socket.on('message', async (payload: ChatMessagePayload) => {
      if (socket.data.subscriptionScope) {
        socket.emit('subscription_error', {
          code: 'SUBSCRIPTION_SCOPE_DENIED',
          message: 'Subscription tokens cannot send messages.',
        });
        return;
      }
      const deliveryId = payload?.deliveryId;
      const userId = socket.data.userId;
      if (
        !userId ||
        typeof deliveryId !== 'string' ||
        !socket.rooms.has(deliveryRoom(deliveryId))
      ) {
        socket.emit('chat_error', {
          event: 'message',
          message: 'Join the delivery room before sending messages',
          deliveryId,
        });
        return;
      }

      try {
        const saved = await chatMessageService.createDeliveryMessage(deliveryId, userId, payload);
        publishScoped(
          io,
          deliveryId,
          'message',
          {
            id: String(saved._id),
            deliveryId,
            content: saved.content,
            sender: { userId, role: saved.senderRole },
            createdAt: new Date(saved.createdAt).toISOString(),
          },
          { audience: 'participants' },
        );
      } catch (err) {
        const message =
          err instanceof InvalidChatMessageError ? err.message : 'Failed to send message';
        if (!(err instanceof InvalidChatMessageError)) {
          logger.error(`[Socket] message persist failed: ${(err as Error).message}`);
        }
        socket.emit('chat_error', { event: 'message', message, deliveryId });
      }
    });

    socket.on('typing', (payload: TypingPayload) => {
      if (socket.data.subscriptionScope) {
        socket.emit('subscription_error', {
          code: 'SUBSCRIPTION_SCOPE_DENIED',
          message: 'Subscription tokens cannot send typing events.',
        });
        return;
      }
      const deliveryId = payload?.deliveryId;
      const userId = socket.data.userId;
      if (
        !userId ||
        typeof deliveryId !== 'string' ||
        !socket.rooms.has(deliveryRoom(deliveryId))
      ) {
        return;
      }
      publishScoped(
        io,
        deliveryId,
        'typing',
        { deliveryId, userId, isTyping: Boolean(payload.isTyping) },
        { audience: 'participants', exceptSocketId: socket.id },
      );
    });

    socket.on('read_receipt', async (payload: ReadReceiptPayload) => {
      if (socket.data.subscriptionScope) {
        socket.emit('subscription_error', {
          code: 'SUBSCRIPTION_SCOPE_DENIED',
          message: 'Subscription tokens cannot send read receipts.',
        });
        return;
      }
      const deliveryId = payload?.deliveryId;
      const userId = socket.data.userId;
      if (
        !userId ||
        typeof deliveryId !== 'string' ||
        !socket.rooms.has(deliveryRoom(deliveryId))
      ) {
        return;
      }
      try {
        const messageIds = await chatMessageService.markRead(
          deliveryId,
          payload.messageIds,
          userId,
        );
        if (messageIds.length === 0) return;
        publishScoped(
          io,
          deliveryId,
          'read_receipt',
          { deliveryId, userId, messageIds, readAt: new Date().toISOString() },
          { audience: 'participants', exceptSocketId: socket.id },
        );
      } catch (err) {
        const message =
          err instanceof InvalidChatMessageError ? err.message : 'Failed to record read receipt';
        socket.emit('chat_error', { event: 'read_receipt', message, deliveryId });
      }
    });

    socket.on('message_ack', (messageId: string) => {
      if (socket.data.subscriptionScope) {
        socket.emit('subscription_error', {
          code: 'SUBSCRIPTION_SCOPE_DENIED',
          message: 'Subscription tokens cannot acknowledge queued messages.',
        });
        return;
      }
      const userId = socket.data.userId;
      if (!userId) {
        logger.warn(`[Socket] Acknowledgement received without userId for socket=${socket.id}`);
        return;
      }

      const removed = messageQueueService.acknowledge(userId, messageId);
      logger.debug(
        removed
          ? `[Socket] Acked queued message messageId=${messageId} userId=${userId}`
          : `[Socket] Ack ignored; messageId=${messageId} not found for userId=${userId}`,
      );
    });

    // ── room leave tracking ──────────────────────────────────────────────────
    socket.on('leave_room', (room: string) => {
      if (room.startsWith(NOTIFICATION_ROOM_PREFIX)) return;
      socket.leave(room);
      const deliveryId = parseDeliveryRoom(room);
      if (deliveryId !== null) {
        for (const topic of SOCKET_EVENT_TOPICS) {
          socket.leave(deliveryTopicRoom(deliveryId, topic));
        }
      }
      socketService.trackRoomLeave(socket.id, room);
      logger.info(`[Socket] id=${socket.id} left room="${room}"`);
    });

    // ── event feed snapshot + live replay ───────────────────────────────────
    socket.on('subscribe_feed', async (payload: { topics: string[]; pageSize?: number }) => {
      const topics = Array.isArray(payload?.topics)
        ? payload.topics.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        : [];
      if (topics.length === 0) return;
      try {
        await eventFeedService.subscribe(socket.id, {
          topics,
          pageSize: payload.pageSize,
          sender: (frame) => {
            socket.emit('feed_frame', frame);
          },
        });
      } catch (err) {
        logger.warn(`[Socket] subscribe_feed failed id=${socket.id}: ${(err as Error).message}`);
      }
    });

    socket.on('unsubscribe_feed', (payload?: { topics?: string[] }) => {
      eventFeedService.unsubscribe(socket.id, payload?.topics);
    });

    // ── disconnect handler ───────────────────────────────────────────────────
    socket.on('disconnect', (reason: string) => {
      eventFeedService.unsubscribe(socket.id);
      // Record disconnection in metrics
      socketMetricsService.recordDisconnection();

      streamRateLimiter.release(socket.id);
      socketService.handleDisconnect(socket, reason);
    });

    // ── error handler ────────────────────────────────────────────────────────
    socket.on('error', (err: Error) => {
      logger.error(`[Socket] Error on id=${socket.id}: ${err.message}`, { stack: err.stack });
    });
  });

  // ─── Application-level health checks ──────────────────────────────────────
  socketService.startHealthChecks(io);

  // ─── Admin live channel (indexer health) ──────────────────────────────────
  adminChannel.attach(io);

  // Capture the live instance so server-side emitters (indexer, jobs) can
  // broadcast without holding a reference to the HTTP server.
  liveServer = io;

  eventFeedService.setEmitter({
    emitContractEvent: (frame) => {
      emitContractEventToRooms(io, frame);
    },
    emitContractEventUpdated: (frame) => {
      emitContractEventUpdateToRooms(io, frame);
    },
  });

  logger.info('[Socket] Socket.IO server initialised and health-check loop started');

  return io;
}

/**
 * Single live Socket.IO entry point: this module is the ONLY server the
 * process starts (`src/server.ts` → `initializeSocketServer`), so all
 * realtime emits route through here — including server-side pushes from
 * background services such as the escrow indexer below.
 *
 * Push a chain-confirmed delivery status change to the delivery's tenant:
 * its participants (`delivery:<id>`) and the operators of the owning fleet
 * (`fleet:<id>`), each frame filtered per recipient (issue #406). Safe to call
 * before the server is initialised or after shutdown: it logs and returns
 * instead of throwing, so a socket outage can never fail the indexer's DB
 * write (issue #212).
 *
 * @param deliveryId - Delivery the status change applies to; names the room.
 * @param payload    - Contract id, delivery id and new status to broadcast.
 */
export function emitDeliveryStatusUpdated(
  deliveryId: string,
  payload: DeliveryStatusUpdatedPayload,
): void {
  eventFeedService.emitDeliveryStatusUpdated(deliveryId, payload, (id, frame) => {
    if (!liveServer) {
      logger.warn(
        `[Socket] delivery_status_updated dropped for delivery=${id} — Socket.IO server not initialised`,
      );
      return;
    }
    liveServer.to(deliveryTopicRoom(id, 'delivery_status_updated')).emit('delivery_status_updated', frame);
  });
}

/** Broadcast a confirmed escrow transition only to its delivery and participants. */
export function emitEscrowLifecycle(
  deliveryId: string,
  participantIds: readonly string[],
  payload: EscrowLifecycleSocketPayload,
): void {
  if (!liveServer) {
    logger.warn(
      `[Socket] ${
        payload.status === 'locked' ? 'escrow_locked' : 'escrow_released'
      } dropped for delivery=${deliveryId} — Socket.IO server not initialised`,
    );
    return;
  }
  publishScoped(liveServer, deliveryId, 'delivery_status_updated', payload, {
    audience: 'tenant',
  });
}

/** Push a successful or failed handoff verification to the delivery's tenant. */
export function emitHandoffEvent(deliveryId: string, payload: HandoffEventPayload): void {
  if (!liveServer) {
    logger.warn(
      `[Socket] handoff_event dropped for delivery=${deliveryId} — Socket.IO server not initialised`,
    );
    return;
  }
  publishScoped(liveServer, deliveryId, 'handoff_event', payload, { audience: 'tenant' });
}

/**
 * Broadcast a validated, typed on-chain `contract_event` frame to the
 * scoped delivery room and global admin channel.
 */
export function emitContractEvent(frame: ContractEventFrame): boolean {
  if (!liveServer) {
    logger.warn(
      `[Socket] contract_event dropped for eventId=${frame.eventId} — Socket.IO server not initialised`,
    );
    return false;
  }
  return emitContractEventToRooms(liveServer, frame);
}

/**
 * Broadcast a batch of `contract_event` frames in ascending ledger order.
 */
export function emitOrderedContractEvents(frames: readonly ContractEventFrame[]): number {
  if (!liveServer) {
    logger.warn('[Socket] contract_event batch dropped — Socket.IO server not initialised');
    return 0;
  }
  return emitOrderedContractEventsToRooms(liveServer, frames);
}

/**
 * Broadcast a confirmation-count update (`contract_event_updated`) for a
 * previously emitted contract event.
 */
export function emitContractEventUpdated(frame: ContractEventUpdatedFrame): boolean {
  if (!liveServer) {
    logger.warn(
      `[Socket] contract_event_updated dropped for eventId=${frame.eventId} — Socket.IO server not initialised`,
    );
    return false;
  }
  return emitContractEventUpdateToRooms(liveServer, frame);
}

/**
 * Gracefully shut down the Socket.IO server:
 *   - Stop the health-check loop.
 *   - Forcibly disconnect every connected client (drain).
 *   - Clear the in-memory connection registry.
 *   - Close the Socket.IO server itself.
 *
 * @param io - The Socket.IO server to shut down.
 */
export async function shutdownSocketServer(io: TypedServer): Promise<void> {
  socketService.stopHealthChecks();
  adminChannel.detach();

  // Drop the emit target first so a late in-flight emit logs instead of
  // writing to a closing server.
  liveServer = null;
  await eventFeedService.drain({ timeoutMs: env.SHUTDOWN_TIMEOUT_MS });
  const activeBefore = socketService.getConnectionCount();
  logger.info(`[Socket] Draining ${activeBefore} active connection(s)...`);

  // Force-close all client sockets so keep-alive / long-polling transports
  // do not hold the process open after HTTP has stopped accepting work.
  io.disconnectSockets(true);
  socketService.clearConnections();

  return new Promise((resolve, reject) => {
    io.close((err) => {
      if (err) {
        logger.error('[Socket] Error during shutdown:', err);
        return reject(err);
      }
      logger.info('[Socket] Socket.IO server shut down cleanly');
      resolve();
    });
  });
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Extract an authenticated user ID from the socket handshake.
 *
 * Clients should pass their JWT in the `auth` object:
 *   `socket = io(url, { auth: { userId: "..." } })`
 *
 * @param socket - The connecting socket.
 * @returns        The userId string, or undefined if absent.
 */
function extractAuthInfo(socket: TypedSocket): { userId?: string; tokenExp?: number } {
  if (socket.data.userId && socket.data.tokenExp) {
    return { userId: socket.data.userId, tokenExp: socket.data.tokenExp };
  }
  const token = extractHandshakeToken(socket);
  if (!token) {
    return {};
  }

  try {
    const decoded = jwt.verify(token, env.JWT_SECRET) as { userId?: string; exp?: number };
    return {
      userId: typeof decoded.userId === 'string' ? decoded.userId : undefined,
      tokenExp: typeof decoded.exp === 'number' ? decoded.exp * 1000 : undefined,
    };
  } catch (err) {
    logger.warn(`JWT verification failed for socket ${socket.id}: ${(err as Error).message}`);
    return {};
  }
}

function extractHandshakeToken(socket: TypedSocket): string | undefined {
  const auth = socket.handshake.auth as Record<string, unknown>;
  const authToken = typeof auth?.token === 'string' ? auth.token.trim() : undefined;
  const queryToken = socket.handshake.query?.token;
  const token = authToken || (typeof queryToken === 'string' ? queryToken.trim() : undefined);
  if (!token) return undefined;
  return token.startsWith('Bearer ') ? token.slice(7) : token;
}

/**
 * Extract a JWT token from the socket handshake.
 *
 * Clients should pass their token in the `auth` object:
 *   `socket = io(url, { auth: { token: 'Bearer <jwt>' } })`
 *
 * @param socket - The connecting socket.
 * @returns        The raw token string, or undefined if absent.
 */
function _extractToken(socket: TypedSocket): string | undefined {
  const auth = socket.handshake.auth as Record<string, unknown>;

  if (typeof auth?.token === 'string' && auth.token.trim()) {
    return auth.token.trim();
  }

  // Fallback: check query params
  const queryToken = socket.handshake.query?.token;
  if (typeof queryToken === 'string' && queryToken.trim()) {
    return queryToken.trim();
  }

  return undefined;
}

function extractFeedCursor(socket: TypedSocket): string | undefined {
  const auth = socket.handshake.auth as Record<string, unknown>;
  if (typeof auth?.cursor === 'string' && auth.cursor.trim()) {
    return auth.cursor.trim();
  }
  const queryCursor = socket.handshake.query?.cursor;
  if (typeof queryCursor === 'string' && queryCursor.trim()) {
    return queryCursor.trim();
  }
  return undefined;
}

async function replayCursorForSocket(
  socket: TypedSocket,
  cursor: string,
  limit?: number,
): Promise<ReplayFromCursorResult> {
  try {
    const result = await eventFeedService.replayFromCursor(cursor, {
      limit,
      connectionId: socket.id,
    });

    if (!result.success) {
      socket.emit('feed_error', {
        code: result.error?.code ?? 'INVALID_CURSOR',
        message: result.error?.message ?? 'Invalid feed cursor',
      });
      return result;
    }

    let replayedCount = 0;
    for (const frame of result.frames) {
      if (!topicSubscriptionManager.matchesTopicFilter(socket.id, frame)) {
        continue;
      }
      socket.emit(ContractSocketEventName.CONTRACT_EVENT, frame);
      replayedCount += 1;
    }

    if (result.nextCursor) {
      socket.emit('feed_cursor', {
        cursor: result.nextCursor,
        ledger: result.lastLedger,
        eventIndex: result.lastEventIndex,
      });
    }

    socket.emit('feed_replay_complete', {
      replayedCount,
      nextCursor: result.nextCursor,
      hasMore: result.hasMore,
    });

    return result;
  } catch (err) {
    const message = (err as Error).message || 'Failed to replay events from cursor';
    logger.error(`[Socket] Cursor replay failed for socketId=${socket.id}: ${message}`);
    socket.emit('feed_error', { code: 'REPLAY_FAILED', message });
    return {
      success: false,
      frames: [],
      nextCursor: null,
      hasMore: false,
      lastLedger: 0,
      lastEventIndex: 0,
      error: { code: 'INVALID_CURSOR', message },
    };
  }
}
