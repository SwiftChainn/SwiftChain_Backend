import env from '../config/env';
import { DeliveryStatusUpdatedPayload } from './socket.types';

type EmitStatus = (deliveryId: string, payload: DeliveryStatusUpdatedPayload) => void;

interface PendingStatus {
  status: string;
  latest: DeliveryStatusUpdatedPayload | null;
  emit: EmitStatus;
  timer: NodeJS.Timeout;
}

/**
 * Coalesces only repeated in-progress heartbeats. Persisted lifecycle events
 * carry an event name or sequence and always bypass compaction.
 */
export class EventFeedService {
  private readonly pending = new Map<string, PendingStatus>();

  constructor(private readonly windowMs = env.SOCKET_EVENT_COMPACTION_WINDOW_MS) {}

  emitDeliveryStatusUpdated(
    deliveryId: string,
    payload: DeliveryStatusUpdatedPayload,
    emit: EmitStatus,
  ): void {
    if (!this.isCompactable(payload)) {
      this.flush(deliveryId);
      emit(deliveryId, payload);
      return;
    }

    const pending = this.pending.get(deliveryId);
    if (!pending) {
      const state: PendingStatus = {
        status: payload.status,
        latest: null,
        emit,
        timer: setTimeout(() => this.flush(deliveryId), this.windowMs),
      };
      state.timer.unref?.();
      this.pending.set(deliveryId, state);
      emit(deliveryId, payload);
      return;
    }

    if (pending.status !== payload.status) {
      this.flush(deliveryId);
      emit(deliveryId, payload);
      return;
    }

    pending.latest = { ...payload, compacted: true };
  }

  flushAll(): void {
    for (const deliveryId of this.pending.keys()) {
      this.flush(deliveryId);
    }
  }

  private isCompactable(payload: DeliveryStatusUpdatedPayload): boolean {
    return payload.status === 'in_progress' && !payload.event && payload.seq === undefined;
  }

  private flush(deliveryId: string): void {
    const pending = this.pending.get(deliveryId);
    if (!pending) return;

    clearTimeout(pending.timer);
    this.pending.delete(deliveryId);
    if (pending.latest) {
      pending.emit(deliveryId, pending.latest);
    }
  }
}

export const eventFeedService = new EventFeedService();
