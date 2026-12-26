import env from '../config/env';
import logger from '../config/logger';
import socketMetricsService from '../services/socketMetricsService';
import {
  RateLimitErrorPayload,
  RateLimitViolationCode,
  TenantContext,
  TypedSocket,
} from './socket.types';

/**
 * Per-connection budgets that protect the realtime event feed:
 *
 *  - **Topics:** how many stream rooms one connection may join. Enforced at
 *    subscribe time.
 *  - **Message rate:** a token bucket over client→server messages, with a
 *    sustained rate plus a burst allowance. Enforced on every inbound packet
 *    before any handler runs.
 *  - **Backlog:** how many outbound frames may sit unsent for one connection.
 *    Enforced at emit time; a slow consumer misses frames instead of growing
 *    server memory without bound. Missed delivery events can be recovered
 *    with `replay_request`.
 *
 * Violations are logged and counted in `socketMetricsService`. The client
 * gets a typed `rate_limit_error`. Refused subscriptions are answered every
 * time, because each one is an explicit request. Message-rate and backlog
 * violations are reported once per streak, so a flooding client cannot turn
 * the limiter into an amplifier.
 *
 * Whitelisted service accounts (`SOCKET_RATE_LIMIT_EXEMPT_USER_IDS`) are
 * exempt from all three budgets. The exemption only applies once the
 * account's tenant context has been resolved from the database, i.e. the
 * account exists and is active; a whitelisted id alone is not enough.
 */

export interface StreamRateLimitConfig {
  maxTopicsPerConnection: number;
  maxMessagesPerSecond: number;
  /** Token-bucket capacity; at least `maxMessagesPerSecond`. */
  messageBurst: number;
  maxBacklog: number;
  exemptUserIds: readonly string[];
}

export function rateLimitConfigFromEnv(): StreamRateLimitConfig {
  return {
    maxTopicsPerConnection: env.SOCKET_MAX_TOPICS_PER_CONNECTION,
    maxMessagesPerSecond: env.SOCKET_MAX_MESSAGES_PER_SECOND,
    messageBurst: env.SOCKET_MESSAGE_BURST,
    maxBacklog: env.SOCKET_MAX_BACKLOG,
    exemptUserIds: env.SOCKET_RATE_LIMIT_EXEMPT_USER_IDS,
  };
}

/** Client events never metered: heartbeats must survive throttling or the client is evicted. */
const UNMETERED_EVENTS: ReadonlySet<string> = new Set(['pong']);

export type BudgetDecision =
  | { allowed: true }
  | {
      allowed: false;
      error: RateLimitErrorPayload;
      /** Whether the client should be told (first violation of a streak). */
      notify: boolean;
    };

const ALLOWED: BudgetDecision = { allowed: true };

interface ConnectionBudget {
  userId?: string;
  tokens: number;
  refilledAt: number;
  exempt: boolean;
  /** Limits this connection is currently violating. */
  violating: Set<RateLimitViolationCode>;
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer, got ${value}`);
  }
}

/** Topic rooms a socket has joined, excluding Socket.IO's private per-socket room. */
export function joinedTopicCount(socket: Pick<TypedSocket, 'id' | 'rooms'>): number {
  return socket.rooms.size - (socket.rooms.has(socket.id) ? 1 : 0);
}

/**
 * Frames queued for a connection but not yet written to its transport.
 * Reads engine.io's write buffer. Returns 0 for remote sockets on other nodes,
 * which enforce their own backlog.
 */
export function pendingOutboundFrames(socket: unknown): number {
  const conn = (socket as { conn?: { writeBuffer?: unknown } } | null)?.conn;
  return Array.isArray(conn?.writeBuffer) ? conn.writeBuffer.length : 0;
}

export class StreamRateLimiter {
  private readonly budgets = new Map<string, ConnectionBudget>();
  private readonly exemptUserIds: ReadonlySet<string>;

  constructor(
    readonly config: StreamRateLimitConfig = rateLimitConfigFromEnv(),
    private readonly now: () => number = Date.now,
  ) {
    assertPositiveInteger('maxTopicsPerConnection', config.maxTopicsPerConnection);
    assertPositiveInteger('maxMessagesPerSecond', config.maxMessagesPerSecond);
    assertPositiveInteger('messageBurst', config.messageBurst);
    assertPositiveInteger('maxBacklog', config.maxBacklog);
    if (config.messageBurst < config.maxMessagesPerSecond) {
      throw new RangeError('messageBurst cannot be lower than maxMessagesPerSecond');
    }
    this.exemptUserIds = new Set(config.exemptUserIds.map((id) => id.toLowerCase()));
  }

  /** Start tracking a connection with a full message budget. */
  register(socketId: string, userId?: string): void {
    this.budgets.set(socketId, {
      userId,
      tokens: this.config.messageBurst,
      refilledAt: this.now(),
      exempt: false,
      violating: new Set(),
    });
  }

  /** Forget a connection; call on disconnect. */
  release(socketId: string): void {
    this.budgets.delete(socketId);
  }

  /** Connections currently tracked. */
  get size(): number {
    return this.budgets.size;
  }

  /**
   * Apply the connection's DB-resolved tenant context. A whitelisted service
   * account becomes exempt from every budget.
   *
   * @returns Whether the connection is now exempt.
   */
  applyTenant(socketId: string, tenant: TenantContext | null): boolean {
    const budget = this.budgets.get(socketId);
    if (!budget || !tenant) return false;

    budget.userId = tenant.userId;
    budget.exempt = this.exemptUserIds.has(tenant.userId.toLowerCase());
    if (budget.exempt) {
      socketMetricsService.recordRateLimitExemption();
      logger.info(
        `[RateLimit] Service-account exemption granted — userId=${tenant.userId} socketId=${socketId}`,
      );
    }
    return budget.exempt;
  }

  isExempt(socketId: string): boolean {
    return this.budgets.get(socketId)?.exempt ?? false;
  }

  /**
   * May the connection join one more topic? Call immediately before joining,
   * with no `await` in between, so concurrent joins cannot overshoot.
   */
  checkSubscription(socketId: string, joinedTopics: number, room: string): BudgetDecision {
    const budget = this.budgets.get(socketId);
    if (budget?.exempt) return ALLOWED;

    const limit = this.config.maxTopicsPerConnection;
    if (joinedTopics < limit) return ALLOWED;

    socketMetricsService.recordRateLimitViolation('TOPIC_LIMIT_EXCEEDED');
    logger.warn(
      `[RateLimit] TOPIC_LIMIT_EXCEEDED — socketId=${socketId} userId=${
        budget?.userId ?? 'anonymous'
      } ` + `room="${room}" joined=${joinedTopics} limit=${limit}`,
    );
    return {
      allowed: false,
      notify: true,
      error: {
        code: 'TOPIC_LIMIT_EXCEEDED',
        message: `Subscription limit of ${limit} topics reached; leave a room first`,
        limit,
        room,
      },
    };
  }

  /** Spend one token for an inbound client message. */
  consumeMessage(socketId: string, event: string): BudgetDecision {
    if (UNMETERED_EVENTS.has(event)) return ALLOWED;

    let budget = this.budgets.get(socketId);
    if (!budget) {
      // A packet can only arrive on a live connection; track it from here.
      this.register(socketId);
      budget = this.budgets.get(socketId) as ConnectionBudget;
    }
    if (budget.exempt) return ALLOWED;

    const { maxMessagesPerSecond: rate, messageBurst: burst } = this.config;
    const now = this.now();
    budget.tokens = Math.min(burst, budget.tokens + ((now - budget.refilledAt) * rate) / 1000);
    budget.refilledAt = now;

    if (budget.tokens >= 1) {
      budget.tokens -= 1;
      budget.violating.delete('MESSAGE_RATE_EXCEEDED');
      return ALLOWED;
    }

    return this.streakViolation(socketId, budget, {
      code: 'MESSAGE_RATE_EXCEEDED',
      message: `Message rate limit of ${rate}/s exceeded; message dropped`,
      limit: rate,
      event,
      retryAfterMs: Math.ceil(((1 - budget.tokens) * 1000) / rate),
    });
  }

  /**
   * May one more frame be queued for this connection? Unknown sockets
   * (already disconnected, or on another node) are judged on the backlog
   * alone and are never notified.
   */
  admitOutbound(socketId: string, backlog: number, event: string): BudgetDecision {
    const budget = this.budgets.get(socketId);
    if (budget?.exempt) return ALLOWED;

    const limit = this.config.maxBacklog;
    if (backlog < limit) {
      budget?.violating.delete('BACKLOG_EXCEEDED');
      return ALLOWED;
    }

    return this.streakViolation(socketId, budget, {
      code: 'BACKLOG_EXCEEDED',
      message: `Outbound backlog of ${limit} frames exceeded; events dropped, use replay_request to recover`,
      limit,
      event,
    });
  }

  /** Count every violation, but log and notify only when a streak starts. */
  private streakViolation(
    socketId: string,
    budget: ConnectionBudget | undefined,
    error: RateLimitErrorPayload,
  ): BudgetDecision {
    socketMetricsService.recordRateLimitViolation(error.code);

    const startsStreak = budget !== undefined && !budget.violating.has(error.code);
    if (startsStreak) {
      budget.violating.add(error.code);
      logger.warn(
        `[RateLimit] ${error.code} — socketId=${socketId} userId=${budget.userId ?? 'anonymous'} ` +
          `event="${error.event}" limit=${error.limit}`,
      );
    }
    return { allowed: false, error, notify: startsStreak };
  }
}

/**
 * `socket.use` middleware enforcing the message budget before any handler
 * runs. A refused packet is dropped: no handler is called and no ack is sent.
 */
export function createInboundRateLimiter(
  socket: Pick<TypedSocket, 'id' | 'emit'>,
  limiter: StreamRateLimiter,
): (packet: unknown[], next: (err?: Error) => void) => void {
  return (packet, next) => {
    const event = typeof packet[0] === 'string' ? packet[0] : 'unknown';
    const decision = limiter.consumeMessage(socket.id, event);
    if (decision.allowed) {
      next();
      return;
    }
    if (decision.notify) socket.emit('rate_limit_error', decision.error);
  };
}

/** Singleton instance shared across the sockets layer. */
export const streamRateLimiter = new StreamRateLimiter();
