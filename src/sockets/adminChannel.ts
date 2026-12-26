import type { RemoteSocket } from 'socket.io';
import logger from '../config/logger';
import { AuditService, auditService } from '../services/auditService';
import {
  IndexerErrorReport,
  IndexerLagReport,
  IndexerProcessedReport,
  IndexerTelemetryService,
  indexerTelemetryService,
} from '../services/indexerTelemetryService';
import { prometheusMetricsService } from '../services/prometheusMetricsService';
import { TenantFanoutServer, TenantIsolationService, tenantIsolationService } from './multiTenancy';
import { pendingOutboundFrames, StreamRateLimiter, streamRateLimiter } from './rateLimit';
import {
  IndexerErrorFrame,
  IndexerLagFrame,
  IndexerProcessedFrame,
  ServerToClientEvents,
  SocketData,
  TypedSocket,
} from './socket.types';

/**
 * Admin-only live operations channel for indexer health.
 *
 * Admins join `admin:indexer` and receive:
 *  - `indexer_lag`: how far the checkpoint trails the network head.
 *  - `indexer_processed`: per-cycle processed/duplicate/failed counts.
 *  - `indexer_error`: cycle failures, handler failures, paused ingestion and
 *    failed lag checks.
 *
 * Frames follow metric updates published to the indexer telemetry hub by
 * the event poller and the lag monitor. There is no timer: no update means
 * no frame. Each payload carries `version` and a channel-wide `seq`.
 *
 * Access:
 *  - Joining re-reads the user's role and status from the database. Only
 *    active `admin` accounts are admitted.
 *  - Every attempt, granted or denied, is written to the audit log. A grant
 *    is refused if its audit entry cannot be written.
 *  - Every frame re-checks each recipient's admin context, so a socket that
 *    got into the room any other way receives nothing and is removed.
 *  - Frames respect the per-connection backlog cap.
 */

export const ADMIN_CHANNEL_VERSION = 1 as const;
export const ADMIN_INDEXER_ROOM = 'admin:indexer';

export type AdminChannelEvent = 'indexer_lag' | 'indexer_processed' | 'indexer_error';

export type AdminJoinDenialReason = 'unauthenticated' | 'not_admin' | 'audit_unavailable';

export type AdminJoinDecision =
  | { allowed: true }
  | { allowed: false; reason: AdminJoinDenialReason };

type AdminFrame = IndexerLagFrame | IndexerProcessedFrame | IndexerErrorFrame;
type IndexerMetricsSource = Pick<typeof prometheusMetricsService, 'getIndexerMetricsSnapshot'>;
type RecipientSocket = RemoteSocket<ServerToClientEvents, SocketData>;

export interface AdminChannelDependencies {
  tenancy?: TenantIsolationService;
  audit?: AuditService;
  telemetry?: IndexerTelemetryService;
  metrics?: IndexerMetricsSource;
  limiter?: StreamRateLimiter;
}

export class AdminChannel {
  private readonly tenancy: TenantIsolationService;
  private readonly audit: AuditService;
  private readonly telemetry: IndexerTelemetryService;
  private readonly metrics: IndexerMetricsSource;
  private readonly limiter: StreamRateLimiter;

  private io: TenantFanoutServer | null = null;
  private unsubscribers: Array<() => void> = [];
  private seq = 0;
  /** Serialises fan-out so frames reach every admin in `seq` order. */
  private delivery: Promise<void> = Promise.resolve();
  /** Latest lag and processed frames, replayed to admins as they join. */
  private readonly latest = new Map<'indexer_lag' | 'indexer_processed', AdminFrame>();

  constructor(dependencies: AdminChannelDependencies = {}) {
    this.tenancy = dependencies.tenancy ?? tenantIsolationService;
    this.audit = dependencies.audit ?? auditService;
    this.telemetry = dependencies.telemetry ?? indexerTelemetryService;
    this.metrics = dependencies.metrics ?? prometheusMetricsService;
    this.limiter = dependencies.limiter ?? streamRateLimiter;
  }

  /** Start relaying telemetry to the channel. Idempotent. */
  attach(io: TenantFanoutServer): void {
    if (this.io) return;
    this.io = io;
    this.unsubscribers = [
      this.telemetry.subscribe('lag', (report) => this.broadcast('indexer_lag', this.lag(report))),
      this.telemetry.subscribe('processed', (report) =>
        this.broadcast('indexer_processed', this.processed(report)),
      ),
      this.telemetry.subscribe('failure', (report) =>
        this.broadcast('indexer_error', this.error(report)),
      ),
    ];
    logger.info(`[AdminChannel] Relaying indexer telemetry to "${ADMIN_INDEXER_ROOM}"`);
  }

  /** Stop relaying (shutdown). Frames already queued still go out. */
  detach(): void {
    this.unsubscribers.forEach((unsubscribe) => unsubscribe());
    this.unsubscribers = [];
    this.io = null;
  }

  /** Resolves once every frame broadcast so far has been fanned out. */
  flush(): Promise<void> {
    return this.delivery;
  }

  /**
   * Authorise a join of {@link ADMIN_INDEXER_ROOM}. The role is read from
   * the database now, not from the connect-time context, so an admin who
   * was demoted or suspended is refused immediately.
   */
  async authorizeJoin(userId: string | undefined): Promise<AdminJoinDecision> {
    const context = await this.tenancy.resolveContext(userId);

    if (!context) {
      logger.warn(
        `[AdminChannel] Join denied — userId=${userId ?? 'anonymous'} reason=unauthenticated`,
      );
      if (userId) await this.auditDenial(userId, 'unauthenticated');
      return { allowed: false, reason: 'unauthenticated' };
    }

    if (!context.isGlobal) {
      logger.warn(
        `[AdminChannel] Join denied — userId=${context.userId} role=${context.role} reason=not_admin`,
      );
      await this.auditDenial(context.userId, 'not_admin');
      return { allowed: false, reason: 'not_admin' };
    }

    try {
      await this.audit.recordAdminChannelAccess({
        actorId: context.userId,
        channel: ADMIN_INDEXER_ROOM,
        outcome: 'granted',
      });
    } catch (error) {
      logger.error(
        `[AdminChannel] Join refused — audit write failed for userId=${context.userId}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return { allowed: false, reason: 'audit_unavailable' };
    }

    logger.info(`[AdminChannel] Join granted — userId=${context.userId}`);
    return { allowed: true };
  }

  /** Send a newly joined admin the latest lag and processed frames, if any. */
  sendSnapshot(socket: Pick<TypedSocket, 'emit'>): void {
    const emit = socket.emit.bind(socket) as (
      event: AdminChannelEvent,
      frame: AdminFrame,
    ) => boolean;
    for (const [event, frame] of this.latest) emit(event, frame);
  }

  // ─── Frame builders ─────────────────────────────────────────────────────────

  private envelope(
    network: string,
    observedAt: string,
  ): {
    version: typeof ADMIN_CHANNEL_VERSION;
    seq: number;
    network: string;
    observedAt: string;
  } {
    this.seq += 1;
    return { version: ADMIN_CHANNEL_VERSION, seq: this.seq, network, observedAt };
  }

  private lag(report: IndexerLagReport): IndexerLagFrame {
    const { network, observedAt, ...lag } = report;
    return { ...this.envelope(network, observedAt), ...lag };
  }

  private processed(report: IndexerProcessedReport): IndexerProcessedFrame {
    const { network, observedAt, ...cycle } = report;
    const totals = this.metrics.getIndexerMetricsSnapshot();
    return {
      ...this.envelope(network, observedAt),
      ...cycle,
      totals: { processed: totals.eventsProcessed, failed: totals.eventsFailed },
    };
  }

  private error(report: IndexerErrorReport): IndexerErrorFrame {
    const { network, observedAt, ...failure } = report;
    return {
      ...this.envelope(network, observedAt),
      ...failure,
      ingestionErrorsTotal: this.metrics.getIndexerMetricsSnapshot().ingestionErrorsTotal,
    };
  }

  // ─── Fan-out ────────────────────────────────────────────────────────────────

  private broadcast(event: AdminChannelEvent, frame: AdminFrame): void {
    if (event !== 'indexer_error') this.latest.set(event, frame);

    const io = this.io;
    if (!io) return;

    this.delivery = this.delivery
      .then(() => this.fanOut(io, event, frame))
      .catch((error: unknown) => {
        logger.error(
          `[AdminChannel] ${event} fan-out failed: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }

  private async fanOut(
    io: TenantFanoutServer,
    event: AdminChannelEvent,
    frame: AdminFrame,
  ): Promise<void> {
    const recipients: RecipientSocket[] = await io.in(ADMIN_INDEXER_ROOM).fetchSockets();

    for (const socket of recipients) {
      if (!socket.data.tenant?.isGlobal) {
        logger.warn(
          `[AdminChannel] Withheld ${event} — socketId=${socket.id} ` +
            `userId=${socket.data.tenant?.userId ?? 'anonymous'} reason=not_admin`,
        );
        socket.leave(ADMIN_INDEXER_ROOM);
        continue;
      }

      const admission = this.limiter.admitOutbound(socket.id, pendingOutboundFrames(socket), event);
      if (!admission.allowed) {
        if (admission.notify) socket.emit('rate_limit_error', admission.error);
        continue;
      }

      (socket.emit as (ev: AdminChannelEvent, data: AdminFrame) => boolean)(event, frame);
    }
  }

  /** Denials are audited best-effort: the request is refused either way. */
  private async auditDenial(actorId: string, reason: AdminJoinDenialReason): Promise<void> {
    try {
      await this.audit.recordAdminChannelAccess({
        actorId,
        channel: ADMIN_INDEXER_ROOM,
        outcome: 'denied',
        reason,
      });
    } catch (error) {
      logger.error(
        `[AdminChannel] Failed to audit denied join for userId=${actorId}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/** Singleton instance shared across the sockets layer. */
export const adminChannel = new AdminChannel();
