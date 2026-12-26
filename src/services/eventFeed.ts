import EventLog from '../models/EventLog';
import User from '../models/User';
import { feedMetrics, FeedSnapshot } from './operationalMetrics';

export interface FeedFrame {
  topic: string;
  cursor: number;
  events: Array<{ eventType: string; transactionHash: string; eventData?: unknown }>;
}
export interface FeedConsumer {
  cursor: number;
  send: (frame: FeedFrame) => Promise<number>;
  status: (snapshot: FeedSnapshot) => void;
}

export async function isFeedAdmin(userId: string): Promise<boolean> {
  return Boolean(
    await User.exists({
      _id: userId,
      role: 'admin',
      status: 'active',
      isActive: true,
      isDeleted: false,
    }),
  );
}

const topics = new Map<string, EventFeed>();

/** One configured stream per topic. Each frame contains a complete committed ledger. */
export class EventFeed {
  private readonly consumers = new Set<FeedConsumer>();
  private readonly draining = new Set<FeedConsumer>();
  private readonly filter;
  private readonly snapshot: FeedSnapshot = {
    lastEmittedOffset: 0,
    consumerLag: 0,
    activeConsumers: 0,
    deliveryFailures: 0,
    paused: false,
  };
  private initialized = false;
  constructor(
    private readonly topic: string,
    network: string,
    contractId: string,
  ) {
    this.filter = { contractId, 'eventData.network': network, 'eventData.topic': topic };
  }
  static find(topic: string): EventFeed | undefined {
    return topics.get(topic);
  }
  register(): void {
    topics.set(this.topic, this);
    feedMetrics.set(this.topic, this.snapshot);
  }
  subscribe(consumer: FeedConsumer): () => void {
    this.consumers.add(consumer);
    this.update();
    void this.drain(consumer);
    return () => {
      this.consumers.delete(consumer);
      this.update();
    };
  }
  pause(): void {
    if (!this.snapshot.paused) {
      this.snapshot.paused = true;
      this.update();
    }
  }
  async commit(checkpoint: number, changed: boolean): Promise<void> {
    if (changed || !this.initialized || this.snapshot.paused) {
      const latest = await EventLog.findOne({
        ...this.filter,
        ledgerSequence: { $lte: checkpoint },
      })
        .sort({ ledgerSequence: -1 })
        .select('ledgerSequence')
        .lean();
      this.snapshot.lastEmittedOffset = latest?.ledgerSequence ?? 0;
      this.initialized = true;
      this.snapshot.paused = false;
      this.update();
    }
    for (const consumer of this.consumers) void this.drain(consumer);
  }
  private update(): void {
    this.snapshot.activeConsumers = this.consumers.size;
    this.snapshot.consumerLag = 0;
    for (const c of this.consumers)
      this.snapshot.consumerLag = Math.max(
        this.snapshot.consumerLag,
        this.snapshot.lastEmittedOffset - c.cursor,
      );
    for (const c of this.consumers) c.status({ ...this.snapshot });
  }
  private async drain(consumer: FeedConsumer): Promise<void> {
    if (this.draining.has(consumer)) return;
    this.draining.add(consumer);
    const ready = (): boolean => this.consumers.has(consumer) && !this.snapshot.paused;
    try {
      while (ready() && consumer.cursor < this.snapshot.lastEmittedOffset) {
        const next = await EventLog.findOne({
          ...this.filter,
          ledgerSequence: { $gt: consumer.cursor, $lte: this.snapshot.lastEmittedOffset },
        })
          .sort({ ledgerSequence: 1 })
          .select('ledgerSequence')
          .lean();
        if (!next) throw new Error('Missing event ledger');
        const cursor = next.ledgerSequence;
        const events = await EventLog.find({ ...this.filter, ledgerSequence: cursor })
          .select('eventType transactionHash eventData -_id')
          .sort({ _id: 1 })
          .lean();
        if (!ready()) return;
        if (
          !events.length ||
          (await consumer.send({ topic: this.topic, cursor, events })) !== cursor
        )
          throw new Error('Unacknowledged event ledger');
        consumer.cursor = cursor;
        this.update();
      }
    } catch {
      if (this.consumers.has(consumer)) {
        this.snapshot.deliveryFailures++;
        this.update();
      }
    } finally {
      this.draining.delete(consumer);
    }
  }
}
