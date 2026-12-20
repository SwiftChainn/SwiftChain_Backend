import { Server as SocketIOServer } from 'socket.io';
import { Server as HttpServer } from 'http';
import env from '../config/env';
import logger from '../config/logger';
import { socketService } from './socket.service';
import { registerSyncHandler } from './syncHandler';
import { registerLocationHandler } from './locationHandler';
import { messageQueueService } from './messageQueue';
import socketMetricsService from '../services/socketMetricsService';
import {
  PongPayload,
  ServerToClientEvents,
  ClientToServerEvents,
  InterServerEvents,
  SocketData,
  TypedSocket,
  DeliveryStatusUpdatedPayload,
  ChatMessagePayload,
  TypingPayload,
  ReadReceiptPayload,
} from './socket.types';
import { chatMessageService, InvalidChatMessageError } from './chatMessage.service';
import { eventFeedService } from './eventFeedService';
import {
  socketSubscriptionTokenService,
  SocketSubscriptionTokenError,
} from '../services/socketSubscriptionTokenService';
import {
  deliveryTopicRoom,
  isSubscriptionTopicAllowed,
  SOCKET_EVENT_TOPICS,
} from './topics';
import jwt from 'jsonwebtoken';

const DELIVERY_ROOM_PREFIX = 'delivery:';

const deliveryRoom = (deliveryId: string): string => `${DELIVERY_ROOM_PREFIX}${deliveryId}`;

/** The delivery id of a `delivery:<id>` room, or null for any other room. */
const parseDeliveryRoom = (room: string): string | null =>
  room.startsWith(DELIVERY_ROOM_PREFIX) ? room.slice(DELIVERY_ROOM_PREFIX.length) : null;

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

    // ── offline sync handler ─────────────────────────────────────────────────
    registerSyncHandler(socket);

    // ── real-time location broadcast handler ─────────────────────────────────
    registerLocationHandler(io, socket);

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
    });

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

      const deliveryId = parseDeliveryRoom(room);
      if (deliveryId !== null) {
        try {
          const allowed = await chatMessageService.canAccessDelivery(
            socket.data.userId,
            deliveryId,
          );
          if (!allowed) {
            logger.warn(`[Socket] id=${socket.id} denied join for room="${room}"`);
            socket.emit('chat_error', {
              event: 'join_room',
              message: 'Not a participant of this delivery',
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
      }

      socket.join(room);
      if (!scope && deliveryId !== null) {
        for (const topic of SOCKET_EVENT_TOPICS) {
          socket.join(deliveryTopicRoom(deliveryId, topic));
        }
      }
      socketService.trackRoomJoin(socket.id, room);
      logger.info(`[Socket] id=${socket.id} joined room="${room}"`);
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
        io.to(deliveryTopicRoom(deliveryId, 'message')).emit('message', {
          id: String(saved._id),
          deliveryId,
          content: saved.content,
          sender: { userId, role: saved.senderRole },
          createdAt: new Date(saved.createdAt).toISOString(),
        });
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
      socket.to(deliveryTopicRoom(deliveryId, 'typing')).emit('typing', {
        deliveryId,
        userId,
        isTyping: Boolean(payload.isTyping),
      });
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
        socket.to(deliveryTopicRoom(deliveryId, 'read_receipt')).emit('read_receipt', {
          deliveryId,
          userId,
          messageIds,
          readAt: new Date().toISOString(),
        });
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

    // ── disconnect handler ───────────────────────────────────────────────────
    socket.on('disconnect', (reason: string) => {
      // Record disconnection in metrics
      socketMetricsService.recordDisconnection();

      socketService.handleDisconnect(socket, reason);
    });

    // ── error handler ────────────────────────────────────────────────────────
    socket.on('error', (err: Error) => {
      logger.error(`[Socket] Error on id=${socket.id}: ${err.message}`, { stack: err.stack });
    });
  });

  // ─── Application-level health checks ──────────────────────────────────────
  socketService.startHealthChecks(io);

  // Capture the live instance so server-side emitters (indexer, jobs) can
  // broadcast without holding a reference to the HTTP server.
  liveServer = io;

  logger.info('[Socket] Socket.IO server initialised and health-check loop started');

  return io;
}

/**
 * Single live Socket.IO entry point: this module is the ONLY server the
 * process starts (`src/server.ts` → `initializeSocketServer`), so all
 * realtime emits route through here — including server-side pushes from
 * background services such as the escrow indexer below.
 *
 * Broadcast a chain-confirmed delivery status change to the delivery's room
 * (`delivery:<id>`, joined via `join_room`). Safe to call before the server
 * is initialised or after shutdown: it logs and returns instead of throwing,
 * so a socket outage can never fail the indexer's DB write (issue #212).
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
  eventFeedService.flushAll();

  // Drop the emit target first so a late in-flight emit logs instead of
  // writing to a closing server.
  liveServer = null;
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
