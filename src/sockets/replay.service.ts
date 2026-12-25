import { Types } from 'mongoose';
import env from '../config/env';
import logger from '../config/logger';
import type { IDeliveryEvent } from '../models/DeliveryEvent';
import {
  DeliveryEventRepository,
  deliveryEventRepository,
} from '../repositories/DeliveryEventRepository';
import {
  decodeReplayCursor,
  encodeReplayCursor,
  ReplayCursorError,
  ReplayCursorPosition,
} from '../utils/replayCursor';
import { DeliveryStatusUpdatedPayload, ReplayBatchPayload, ReplayErrorCode } from './socket.types';

/** Refusals the service itself can raise; transport-level codes live in the handler. */
export type ReplayServiceErrorCode = Exclude<
  ReplayErrorCode,
  'UNAUTHENTICATED' | 'NOT_SUBSCRIBED' | 'INTERNAL'
>;

/** A replay request the client is expected to correct (or resync) rather than retry as-is. */
export class ReplayError extends Error {
  constructor(
    public readonly code: ReplayServiceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ReplayError';
  }
}

/** Untrusted replay parameters, straight off the socket. */
export interface ReplayRequest {
  deliveryId: unknown;
  cursor?: unknown;
  limit?: unknown;
}

export interface ReplayServiceOptions {
  /** Hard cap on events per page. Defaults to `SOCKET_REPLAY_MAX_BATCH`. */
  maxBatchSize?: number;
  /** Cursor age after which it is refused as stale. Defaults to `SOCKET_REPLAY_CURSOR_TTL_MS`. */
  cursorTtlMs?: number;
  /** Cursor signing secret. Defaults to `JWT_SECRET`. */
  secret?: string;
  events?: DeliveryEventRepository;
}

/**
 * ReplayService lets a reconnecting client recover exactly the delivery events
 * it missed, in order, from the last cursor it saw.
 *
 * Guarantees rest on the `DeliveryEvent` log: `seq` is 1-based, gapless and
 * unique per delivery, so "everything after seq N" is a well-defined set and
 * keyset pages over it never skip or repeat an event. The service additionally
 * verifies contiguity on every page, so if history were ever truncated the
 * client is told to resync instead of silently receiving a gap.
 */
export class ReplayService {
  public readonly maxBatchSize: number;
  private readonly cursorTtlMs: number;
  private readonly secret: string;
  private readonly events: DeliveryEventRepository;

  constructor(options: ReplayServiceOptions = {}) {
    const maxBatchSize = options.maxBatchSize ?? env.SOCKET_REPLAY_MAX_BATCH;
    if (!Number.isInteger(maxBatchSize) || maxBatchSize < 1) {
      throw new RangeError(`maxBatchSize must be a positive integer, got ${maxBatchSize}`);
    }

    this.maxBatchSize = maxBatchSize;
    this.cursorTtlMs = options.cursorTtlMs ?? env.SOCKET_REPLAY_CURSOR_TTL_MS;
    this.secret = options.secret ?? env.JWT_SECRET;
    this.events = options.events ?? deliveryEventRepository;
  }

  /** Sign a cursor meaning "seen every event of `deliveryId` up to `seq`". */
  public issueCursor(deliveryId: string, seq: number): string {
    return encodeReplayCursor({ deliveryId, seq, issuedAt: Date.now() }, this.secret);
  }

  /**
   * Return the next page of events after the request's cursor.
   *
   * @throws {ReplayError} When the request is invalid or the cursor is
   *   malformed, forged, scoped to another delivery, expired, or points at
   *   history the server can no longer replay without a gap.
   */
  public async replay(request: ReplayRequest): Promise<ReplayBatchPayload> {
    const { deliveryId } = request;
    if (typeof deliveryId !== 'string' || !Types.ObjectId.isValid(deliveryId)) {
      throw new ReplayError('INVALID_REQUEST', 'deliveryId must be a valid ObjectId');
    }

    const limit = this.resolveLimit(request.limit);
    const afterSeq = this.resolveAfterSeq(deliveryId, request.cursor);

    // One extra row tells us whether another page follows, without a count query.
    const rows = await this.events.listAfterSeq(deliveryId, afterSeq, limit + 1);
    const page = rows.slice(0, limit);

    if (page.length === 0) {
      if (afterSeq > 0) await this.assertWithinLog(deliveryId, afterSeq);
    } else {
      this.assertContiguous(deliveryId, afterSeq, page);
    }

    const lastSeq = page.length > 0 ? page[page.length - 1].seq : afterSeq;

    return {
      deliveryId,
      events: page.map((event) => this.toPayload(deliveryId, event)),
      // Re-issued even for an empty page so an idle client's cursor stays fresh.
      nextCursor: this.issueCursor(deliveryId, lastSeq),
      hasMore: rows.length > limit,
    };
  }

  // ─── Private helpers ────────────────────────────────────────────────────────

  private resolveLimit(limit: unknown): number {
    if (limit === undefined || limit === null) return this.maxBatchSize;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) {
      throw new ReplayError('INVALID_REQUEST', 'limit must be a positive integer');
    }
    return Math.min(limit, this.maxBatchSize);
  }

  /** Map the cursor to the seq to resume after; no cursor means "from the start". */
  private resolveAfterSeq(deliveryId: string, cursor: unknown): number {
    if (cursor === undefined || cursor === null) return 0;

    let position: ReplayCursorPosition;
    try {
      position = decodeReplayCursor(cursor, this.secret);
    } catch (error) {
      if (error instanceof ReplayCursorError) throw new ReplayError(error.code, error.message);
      throw error;
    }

    if (position.deliveryId !== deliveryId) {
      throw new ReplayError(
        'CURSOR_SCOPE_MISMATCH',
        'Replay cursor was issued for a different delivery',
      );
    }

    if (Date.now() - position.issuedAt > this.cursorTtlMs) {
      throw new ReplayError(
        'CURSOR_EXPIRED',
        'Replay cursor has expired; resync from GET /api/v1/deliveries/:id/events',
      );
    }

    return position.seq;
  }

  /**
   * An empty page after a non-zero cursor is only legitimate when the client
   * is fully caught up. A cursor beyond the head means the log it was issued
   * against no longer exists, so replaying "nothing" would hide a reset.
   */
  private async assertWithinLog(deliveryId: string, afterSeq: number): Promise<void> {
    const headSeq = await this.events.getLastSeq(deliveryId);
    if (afterSeq > headSeq) {
      logger.warn(
        `[Replay] Cursor ahead of log — delivery=${deliveryId} cursorSeq=${afterSeq} headSeq=${headSeq}`,
      );
      throw new ReplayError(
        'CURSOR_AHEAD_OF_LOG',
        'Replay cursor is ahead of the event log; resync from GET /api/v1/deliveries/:id/events',
      );
    }
  }

  private assertContiguous(deliveryId: string, afterSeq: number, page: IDeliveryEvent[]): void {
    page.forEach((event, index) => {
      const expectedSeq = afterSeq + index + 1;
      if (event.seq !== expectedSeq) {
        logger.error(
          `[Replay] Event log gap — delivery=${deliveryId} expectedSeq=${expectedSeq} foundSeq=${event.seq}`,
        );
        throw new ReplayError(
          'HISTORY_GAP',
          'Missed events are no longer available; resync from GET /api/v1/deliveries/:id/events',
        );
      }
    });
  }

  /**
   * Same shape as the live `delivery_status_updated` broadcast, minus
   * `contractId`, which belongs to the delivery rather than the event.
   */
  private toPayload(deliveryId: string, event: IDeliveryEvent): DeliveryStatusUpdatedPayload {
    return {
      deliveryId,
      status: event.toStatus,
      event: event.event,
      seq: event.seq,
      occurredAt: event.occurredAt.toISOString(),
      cursor: this.issueCursor(deliveryId, event.seq),
    };
  }
}

/** Singleton instance shared across the sockets layer. */
export const replayService = new ReplayService();
