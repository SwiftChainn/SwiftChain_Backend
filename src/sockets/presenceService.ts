import env from '../config/env';
import logger from '../config/logger';
import EventCorrelation from '../models/EventCorrelation';
import { Delivery } from '../models/Delivery';

export type PresenceStatus = 'online' | 'offline';
export type ActivityStatus =
  | 'online'
  | 'awaiting_release'
  | 'released'
  | 'disputed'
  | 'reputation_updated'
  | 'unknown';

export interface PresencePayload {
  userId: string;
  status: PresenceStatus;
  activityStatus: ActivityStatus;
  schemaVersion: number;
  updatedAt: string;
}

type PresenceEmitter = (userId: string, payload: PresencePayload) => void;

export class PresenceService {
  private readonly connectedUsers = new Map<string, number>();
  private readonly activityCache = new Map<string, { value: ActivityStatus; expiresAt: number }>();
  private emitter: PresenceEmitter | null = null;

  setEmitter(emitter: PresenceEmitter): void {
    this.emitter = emitter;
  }

  markConnected(userId: string): void {
    this.connectedUsers.set(userId, (this.connectedUsers.get(userId) ?? 0) + 1);
  }

  markDisconnected(userId: string): void {
    const remaining = (this.connectedUsers.get(userId) ?? 0) - 1;
    if (remaining > 0) this.connectedUsers.set(userId, remaining);
    else this.connectedUsers.delete(userId);
  }

  heartbeat(userId: string): void {
    if (!this.connectedUsers.has(userId)) this.connectedUsers.set(userId, 1);
  }

  async getPresence(userId: string, correlatedEntityId?: string): Promise<PresencePayload> {
    const activityStatus = correlatedEntityId
      ? await this.getActivityStatus(correlatedEntityId)
      : 'unknown';
    return {
      userId,
      status: this.connectedUsers.has(userId) ? 'online' : 'offline',
      activityStatus,
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
    };
  }

  async onOnChainEvent(entityId: string): Promise<void> {
    this.activityCache.delete(entityId);
    try {
      const deliveries = await Delivery.find({
        _id: entityId,
      }).select('sender recipient userId driverId');

      const participants = new Set<string>();
      for (const delivery of deliveries) {
        for (const id of [
          delivery.sender,
          delivery.recipient,
          delivery.userId,
          delivery.driverId,
        ]) {
          if (id) participants.add(String(id));
        }
      }

      for (const participantId of participants) {
        const payload = await this.getPresence(participantId, entityId);
        this.emitter?.(participantId, payload);
      }
    } catch (error) {
      logger.warn('[PresenceService] Failed to push on-chain presence update', error);
    }
  }

  async getActivityStatus(entityId: string): Promise<ActivityStatus> {
    const cached = this.activityCache.get(entityId);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    try {
      const correlation = await EventCorrelation.findOne({ entityId })
        .sort({ ledgerSequence: -1, createdAt: -1 })
        .lean();
      const activityStatus = correlation ? this.deriveActivityStatus(correlation.topic) : 'unknown';
      this.activityCache.set(entityId, {
        value: activityStatus,
        expiresAt: Date.now() + env.PRESENCE_ACTIVITY_CACHE_TTL_MS,
      });
      return activityStatus;
    } catch (error) {
      logger.warn(`[PresenceService] Falling back for entity=${entityId}`, error);
      return 'unknown';
    }
  }

  deriveActivityStatus(topic?: string | null): ActivityStatus {
    const normalized = (topic ?? '').toLowerCase();
    if (normalized.includes('released') || normalized.includes('release')) return 'released';
    if (normalized.includes('dispute')) return 'disputed';
    if (normalized.includes('reputation')) return 'reputation_updated';
    if (normalized.includes('lock') || normalized.includes('fund')) return 'awaiting_release';
    return 'unknown';
  }

  clear(): void {
    this.activityCache.clear();
    this.connectedUsers.clear();
  }
}

export const presenceService = new PresenceService();
