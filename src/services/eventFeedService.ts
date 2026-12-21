import EventLog from '../models/EventLog';
import EventFeedCursor from '../models/EventFeedCursor';
import logger from '../config/logger';

export const SNAPSHOT_VERSION = 1;
export const DEFAULT_SNAPSHOT_PAGE_SIZE = 50;
export const MAX_SNAPSHOT_PAGE_SIZE = 200;
export const DEFAULT_MAX_QUEUE_SIZE = 100;
export const DEFAULT_HIGH_WATER_MARK = 80;
export const DEFAULT_LOW_WATER_MARK = 40;

export interface FeedEventFrame {
  id: string;
  topic: string;
  ledgerSequence: number;
  payload: Record<string, unknown>;
  occurredAt: string;
}

export interface SnapshotFrame {
  type: 'snapshot';
  version: number;
  topic: string;
  page: number;
  hasMore: boolean;
  watermark: { ledgerSequence: number; eventId: string };
  entities: FeedEventFrame[];
}

export interface LiveFrame {
  type: 'live';
  topic: string;
  event: FeedEventFrame;
}

export type EventFeedFrame = SnapshotFrame | LiveFrame;

export type FrameSender = (frame: EventFeedFrame) => Promise<void> | void;

export interface SubscribeOptions {
  topics: string[];
  sender: FrameSender;
  pageSize?: number;
  retryAttempts?: number;
  retryDelayMs?: number;
  maxQueueSize?: number;
  highWaterMark?: number;
  lowWaterMark?: number;
}

export interface SnapshotLoader {
  loadPage(
    topic: string,
    page: number,
    pageSize: number,
  ): Promise<{ entities: FeedEventFrame[]; hasMore: boolean }>;
}

export interface CursorPersister {
  saveCursor(
    clientId: string,
    topic: string,
    watermark: { ledgerSequence: number; eventId: string },
  ): Promise<void>;
}

export interface BackpressureMetrics {
  backpressureEvents: number;
  droppedFrames: number;
  recoveredConnections: number;
  pausedClients: number;
}

interface ClientSubscriptionState {
  clientId: string;
  topics: Set<string>;
  sender: FrameSender;
  queue: LiveFrame[];
  maxQueueSize: number;
  highWaterMark: number;
  lowWaterMark: number;
  paused: boolean;
  flushing: boolean;
  watermarkByTopic: Map<string, { ledgerSequence: number; eventId: string }>;
  snapshotInProgress: Set<string>;
  snapshotBuffer: Map<string, LiveFrame[]>;
}

const defaultSnapshotLoader: SnapshotLoader = {
  async loadPage(topic: string, page: number, pageSize: number) {
    const skip = page * pageSize;
    const docs = await EventLog.find({ eventType: topic })
      .sort({ ledgerSequence: 1, _id: 1 })
      .skip(skip)
      .limit(pageSize + 1)
      .lean();
    const hasMore = docs.length > pageSize;
    const slice = hasMore ? docs.slice(0, pageSize) : docs;
    const entities: FeedEventFrame[] = slice.map((doc) => ({
      id: String(doc._id),
      topic: String(doc.eventType),
      ledgerSequence: doc.ledgerSequence,
      payload: (doc.eventData as Record<string, unknown>) ?? {},
      occurredAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : new Date().toISOString(),
    }));
    return { entities, hasMore };
  },
};

const defaultCursorPersister: CursorPersister = {
  async saveCursor(clientId, topic, watermark) {
    await EventFeedCursor.findOneAndUpdate(
      { clientId, topic },
      {
        $set: {
          lastLedgerSequence: watermark.ledgerSequence,
          lastEventId: watermark.eventId,
        },
      },
      { upsert: true, new: true },
    );
  },
};

function isAfterWatermark(
  event: FeedEventFrame,
  watermark: { ledgerSequence: number; eventId: string } | undefined,
): boolean {
  if (!watermark) return true;
  if (event.ledgerSequence !== watermark.ledgerSequence) {
    return event.ledgerSequence > watermark.ledgerSequence;
  }
  return event.id.localeCompare(watermark.eventId) > 0;
}

export class EventFeedService {
  private readonly clients = new Map<string, ClientSubscriptionState>();
  private readonly snapshotLoader: SnapshotLoader;
  private readonly cursorPersister: CursorPersister;
  private draining = false;
  private metrics: BackpressureMetrics = {
    backpressureEvents: 0,
    droppedFrames: 0,
    recoveredConnections: 0,
    pausedClients: 0,
  };

  constructor(options?: { snapshotLoader?: SnapshotLoader; cursorPersister?: CursorPersister }) {
    this.snapshotLoader = options?.snapshotLoader ?? defaultSnapshotLoader;
    this.cursorPersister = options?.cursorPersister ?? defaultCursorPersister;
  }

  public isDraining(): boolean {
    return this.draining;
  }

  public getMetrics(): BackpressureMetrics {
    return {
      ...this.metrics,
      pausedClients: Array.from(this.clients.values()).filter((c) => c.paused).length,
    };
  }

  public getClientQueueLength(clientId: string): number {
    return this.clients.get(clientId)?.queue.length ?? 0;
  }

  public isClientPaused(clientId: string): boolean {
    return this.clients.get(clientId)?.paused ?? false;
  }

  public async subscribe(clientId: string, options: SubscribeOptions): Promise<void> {
    if (this.draining) {
      throw new Error('EventFeedService is shutting down');
    }
    const pageSize = Math.min(
      Math.max(1, options.pageSize ?? DEFAULT_SNAPSHOT_PAGE_SIZE),
      MAX_SNAPSHOT_PAGE_SIZE,
    );
    const retryAttempts = Math.max(1, options.retryAttempts ?? 3);
    const retryDelayMs = Math.max(0, options.retryDelayMs ?? 10);
    const maxQueueSize = Math.max(1, options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE);
    const highWaterMark = Math.min(
      maxQueueSize,
      Math.max(1, options.highWaterMark ?? DEFAULT_HIGH_WATER_MARK),
    );
    const lowWaterMark = Math.min(
      highWaterMark,
      Math.max(0, options.lowWaterMark ?? DEFAULT_LOW_WATER_MARK),
    );

    const state: ClientSubscriptionState = {
      clientId,
      topics: new Set(options.topics),
      sender: options.sender,
      queue: [],
      maxQueueSize,
      highWaterMark,
      lowWaterMark,
      paused: false,
      flushing: false,
      watermarkByTopic: new Map(),
      snapshotInProgress: new Set(options.topics),
      snapshotBuffer: new Map(),
    };
    this.clients.set(clientId, state);

    for (const topic of options.topics) {
      let page = 0;
      let hasMore = true;
      let watermark = { ledgerSequence: 0, eventId: '' };

      while (hasMore) {
        const result = await this.snapshotLoader.loadPage(topic, page, pageSize);
        if (result.entities.length > 0) {
          const last = result.entities[result.entities.length - 1];
          watermark = { ledgerSequence: last.ledgerSequence, eventId: last.id };
        }
        const frame: SnapshotFrame = {
          type: 'snapshot',
          version: SNAPSHOT_VERSION,
          topic,
          page,
          hasMore: result.hasMore,
          watermark,
          entities: result.entities,
        };
        await this.deliverWithRetry(state.sender, frame, retryAttempts, retryDelayMs);
        state.watermarkByTopic.set(topic, watermark);
        hasMore = result.hasMore;
        page += 1;
      }

      state.snapshotInProgress.delete(topic);
      const buffered = state.snapshotBuffer.get(topic) ?? [];
      state.snapshotBuffer.delete(topic);
      for (const liveFrame of buffered) {
        if (isAfterWatermark(liveFrame.event, state.watermarkByTopic.get(topic))) {
          this.enqueueForClient(state, liveFrame);
        }
      }
    }

    await this.flushClientQueue(state);
  }

  public unsubscribe(clientId: string, topics?: string[]): void {
    const state = this.clients.get(clientId);
    if (!state) return;
    if (!topics || topics.length === 0) {
      this.clients.delete(clientId);
      return;
    }
    for (const topic of topics) {
      state.topics.delete(topic);
    }
    if (state.topics.size === 0) {
      this.clients.delete(clientId);
    }
  }

  public async publish(event: FeedEventFrame): Promise<void> {
    if (this.draining) {
      return;
    }
    const frame: LiveFrame = { type: 'live', topic: event.topic, event };
    const deliveries: Promise<void>[] = [];

    for (const state of this.clients.values()) {
      if (!state.topics.has(event.topic)) continue;
      if (state.snapshotInProgress.has(event.topic)) {
        const buf = state.snapshotBuffer.get(event.topic) ?? [];
        buf.push(frame);
        state.snapshotBuffer.set(event.topic, buf);
        continue;
      }
      if (!isAfterWatermark(event, state.watermarkByTopic.get(event.topic))) {
        continue;
      }
      this.enqueueForClient(state, frame);
      deliveries.push(this.flushClientQueue(state));
    }

    await Promise.allSettled(deliveries);
  }

  public async drain(options?: { timeoutMs?: number }): Promise<{
    flushedFrames: number;
    droppedFrames: number;
    persistedCursors: number;
  }> {
    this.draining = true;
    const timeoutMs = Math.max(10, options?.timeoutMs ?? 5000);
    const deadline = Date.now() + timeoutMs;
    let flushedFrames = 0;
    let droppedFrames = 0;
    let persistedCursors = 0;

    for (const state of this.clients.values()) {
      while (state.queue.length > 0 && Date.now() < deadline) {
        const next = state.queue[0];
        try {
          await Promise.race([
            Promise.resolve(state.sender(next)),
            new Promise<never>((_, reject) =>
              setTimeout(
                () => reject(new Error('drain flush timeout')),
                Math.max(1, deadline - Date.now()),
              ),
            ),
          ]);
          state.queue.shift();
          state.watermarkByTopic.set(next.topic, {
            ledgerSequence: next.event.ledgerSequence,
            eventId: next.event.id,
          });
          flushedFrames += 1;
        } catch {
          break;
        }
      }

      if (state.queue.length > 0) {
        droppedFrames += state.queue.length;
        logger.warn(
          `[EventFeed] Dropped tail frames on shutdown client=${state.clientId} count=${state.queue.length}`,
        );
        state.queue.length = 0;
      }

      for (const [topic, watermark] of state.watermarkByTopic.entries()) {
        try {
          await this.cursorPersister.saveCursor(state.clientId, topic, watermark);
          persistedCursors += 1;
        } catch (err) {
          logger.error(
            `[EventFeed] Failed to persist cursor client=${state.clientId} topic=${topic}: ${
              (err as Error).message
            }`,
          );
        }
      }
    }

    this.clients.clear();
    return { flushedFrames, droppedFrames, persistedCursors };
  }

  public reset(): void {
    this.draining = false;
    this.clients.clear();
    this.metrics = {
      backpressureEvents: 0,
      droppedFrames: 0,
      recoveredConnections: 0,
      pausedClients: 0,
    };
  }

  private enqueueForClient(state: ClientSubscriptionState, frame: LiveFrame): void {
    if (state.queue.length >= state.maxQueueSize) {
      state.queue.shift();
      this.metrics.droppedFrames += 1;
    }
    state.queue.push(frame);
    if (!state.paused && state.queue.length >= state.highWaterMark) {
      state.paused = true;
      this.metrics.backpressureEvents += 1;
    }
  }

  private async flushClientQueue(state: ClientSubscriptionState): Promise<void> {
    if (state.flushing) return;
    state.flushing = true;
    try {
      while (state.queue.length > 0) {
        const next = state.queue[0];
        await state.sender(next);
        state.queue.shift();
        state.watermarkByTopic.set(next.topic, {
          ledgerSequence: next.event.ledgerSequence,
          eventId: next.event.id,
        });
        if (state.paused && state.queue.length <= state.lowWaterMark) {
          state.paused = false;
          this.metrics.recoveredConnections += 1;
        }
      }
    } catch (err) {
      logger.warn(
        `[EventFeed] Delivery paused for client=${state.clientId}: ${(err as Error).message}`,
      );
    } finally {
      state.flushing = false;
    }
  }

  private async deliverWithRetry(
    sender: FrameSender,
    frame: EventFeedFrame,
    attempts: number,
    delayMs: number,
  ): Promise<void> {
    let lastError: unknown;
    for (let i = 0; i < attempts; i += 1) {
      try {
        await sender(frame);
        return;
      } catch (err) {
        lastError = err;
        if (i + 1 < attempts && delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs * (i + 1)));
        }
      }
    }
    throw lastError;
  }
}

export const eventFeedService = new EventFeedService();
export default eventFeedService;
