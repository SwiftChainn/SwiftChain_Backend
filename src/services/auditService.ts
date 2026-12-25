import crypto from 'crypto';
import { FilterQuery, Types } from 'mongoose';
import AuditLog, { IAuditLog } from '../models/AuditLog';

/** An ObjectId for a well-formed id, or null so a malformed one never fails the audit write. */
const toObjectIdOrNull = (id: string): Types.ObjectId | null =>
  Types.ObjectId.isValid(id) ? new Types.ObjectId(id) : null;

export type HandoffAuditOutcome = 'verified' | 'invalid' | 'expired' | 'reused';

export interface HandoffScanInput {
  deliveryId?: string;
  token: string;
  outcome: HandoffAuditOutcome;
  failureReason?: string;
  device?: string;
  ip?: string;
  actorId?: string;
}

/** Audit action recorded whenever a platform admin is granted a tenant-scoped stream. */
export const GLOBAL_STREAM_ACCESS_ACTION = 'socket.stream.global_access';

export interface StreamAccessInput {
  actorId: string;
  /** Room name the admin subscribed to, e.g. `fleet:<id>`. */
  stream: string;
  targetType: 'Delivery' | 'Fleet';
  targetId: string;
}

/** Audit action recorded for every attempt to join an admin-only live channel. */
export const ADMIN_CHANNEL_ACCESS_ACTION = 'socket.admin_channel.access';

export interface AdminChannelAccessInput {
  actorId: string;
  channel: string;
  outcome: 'granted' | 'denied';
  reason?: string;
}

export class AuditService {
  private queue: Array<Record<string, unknown>> = [];

  /** Record an attempt to join an admin-only channel, granted or denied. */
  async recordAdminChannelAccess(input: AdminChannelAccessInput): Promise<void> {
    await AuditLog.create({
      action: ADMIN_CHANNEL_ACCESS_ACTION,
      actor: toObjectIdOrNull(input.actorId),
      targetType: 'SocketChannel',
      targetId: null,
      description: `Admin channel ${input.channel} access ${input.outcome}`,
      meta: {
        channel: input.channel,
        outcome: input.outcome,
        reason: input.reason ?? null,
        timestamp: new Date().toISOString(),
      },
    });
  }

  /**
   * Record a platform admin subscribing to another tenant's event stream.
   * Written immediately (not batched): cross-tenant access must be traceable
   * even if the process dies right after the grant.
   */
  async recordStreamAccess(input: StreamAccessInput): Promise<void> {
    await AuditLog.create({
      action: GLOBAL_STREAM_ACCESS_ACTION,
      actor: toObjectIdOrNull(input.actorId),
      targetType: input.targetType,
      targetId: toObjectIdOrNull(input.targetId),
      description: `Admin subscribed to ${input.stream}`,
      meta: { stream: input.stream, timestamp: new Date().toISOString() },
    });
  }

  async recordHandoffScan(input: HandoffScanInput): Promise<void> {
    const targetId =
      input.deliveryId && Types.ObjectId.isValid(input.deliveryId)
        ? new Types.ObjectId(input.deliveryId)
        : null;

    this.queue.push({
      action: 'handoff.scan',
      actor:
        input.actorId && Types.ObjectId.isValid(input.actorId)
          ? new Types.ObjectId(input.actorId)
          : null,
      targetType: 'Delivery',
      targetId,
      description: `Handoff scan ${input.outcome}`,
      meta: {
        tokenOutcome: input.outcome,
        ...(input.failureReason ? { failureReason: input.failureReason } : {}),
        tokenHash: input.token,
        device: input.device?.slice(0, 512) ?? null,
        ip: input.ip?.slice(0, 64) ?? null,
        timestamp: new Date().toISOString(),
      },
    });

    if (this.queue.length >= 50) await this.flushHandoffScans();
  }

  async flushHandoffScans(): Promise<void> {
    if (!this.queue.length) return;
    const batch = this.queue.splice(0, 50);
    await AuditLog.insertMany(batch, { ordered: false });
  }

  async listHandoffScans(filters: {
    page: number;
    limit: number;
    outcome?: HandoffAuditOutcome;
    deliveryId?: string;
  }): Promise<{ items: unknown[]; total: number; page: number; limit: number }> {
    const page = Math.max(1, filters.page);
    const limit = Math.min(100, Math.max(1, filters.limit));
    const query: Record<string, unknown> = { action: 'handoff.scan' };
    if (filters.outcome) query['meta.tokenOutcome'] = filters.outcome;
    if (filters.deliveryId && Types.ObjectId.isValid(filters.deliveryId)) {
      query.targetId = new Types.ObjectId(filters.deliveryId);
    }

    const [items, total] = await Promise.all([
      AuditLog.find(query)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      AuditLog.countDocuments(query),
    ]);

    return { items, total, page, limit };
  }

  async countRepeatedFailures(deliveryId: string, ip?: string): Promise<number> {
    const query: Record<string, unknown> = {
      action: 'handoff.scan',
      'meta.tokenOutcome': { $nin: ['verified', 'success'] },
    };
    if (Types.ObjectId.isValid(deliveryId)) {
      query.targetId = new Types.ObjectId(deliveryId);
    }
    if (ip) query['meta.ip'] = ip;
    return AuditLog.countDocuments(query);
  }

  /**
   * Record a structured verification, proof-view, or proof-export audit event.
   *
   * Actor identity (or a hashed token fingerprint for public calls), escrow id,
   * proof version/digest, outcome, and inferred IP/UA are persisted.
   */
  async recordVerificationEvent(input: VerificationAuditInput): Promise<void> {
    const targetId =
      input.escrowId && Types.ObjectId.isValid(input.escrowId)
        ? new Types.ObjectId(input.escrowId)
        : null;
    const actor =
      input.actorId && Types.ObjectId.isValid(input.actorId)
        ? new Types.ObjectId(input.actorId)
        : null;
    const isPublic = input.public ?? !actor;
    const tokenFingerprint = input.actorToken ? fingerprintAuditToken(input.actorToken) : null;

    const meta: Record<string, unknown> = {
      actorType: actor ? 'user' : isPublic ? 'public' : tokenFingerprint ? 'token' : 'anonymous',
      actorToken: tokenFingerprint,
      escrowId: input.escrowId ?? null,
      proofDigest: input.proofDigest ?? null,
      proofVersion: input.proofVersion ?? null,
      outcome: input.outcome,
      public: isPublic,
      ip: input.ip ? input.ip.slice(0, 64) : null,
      userAgent: input.userAgent ? input.userAgent.slice(0, 512) : null,
      ...(input.metadata ?? {}),
    };

    await AuditLog.create({
      action: input.action,
      actor,
      targetType: 'Escrow',
      targetId,
      description: `${input.action} ${input.outcome}`,
      meta,
    });
  }

  /** Convenience wrapper for an authenticated/public verification request. */
  async recordVerificationRequest(input: Omit<VerificationAuditInput, 'action'>): Promise<void> {
    await this.recordVerificationEvent({ ...input, action: 'verification.request' });
  }

  /** Convenience wrapper for a proof-view event. */
  async recordProofView(input: Omit<VerificationAuditInput, 'action'>): Promise<void> {
    await this.recordVerificationEvent({ ...input, action: 'proof.view' });
  }

  /** Convenience wrapper for a proof-export event. */
  async recordProofExport(input: Omit<VerificationAuditInput, 'action'>): Promise<void> {
    await this.recordVerificationEvent({ ...input, action: 'proof.export' });
  }

  /**
   * Admin query for the verification audit trail. Supports filtering by action,
   * outcome, escrow, actor, public/authenticated, IP, and date range.
   */
  async listVerificationEvents(
    filters: VerificationAuditQuery = {},
  ): Promise<VerificationAuditPage> {
    const page = Math.max(1, Math.floor(filters.page ?? 1));
    const limit = Math.min(100, Math.max(1, Math.floor(filters.limit ?? 20)));
    const clauses: FilterQuery<IAuditLog>[] = [];

    if (filters.action) {
      clauses.push({ action: filters.action });
    } else {
      clauses.push({ action: { $in: [...VERIFICATION_AUDIT_ACTIONS] } });
    }

    if (filters.outcome) {
      clauses.push({ 'meta.outcome': filters.outcome });
    }
    if (filters.escrowId) {
      const escrowClauses: FilterQuery<IAuditLog>[] = [{ 'meta.escrowId': filters.escrowId }];
      if (Types.ObjectId.isValid(filters.escrowId)) {
        escrowClauses.push({ targetId: new Types.ObjectId(filters.escrowId) });
      }
      clauses.push({ $or: escrowClauses });
    }
    if (filters.actorId) {
      if (Types.ObjectId.isValid(filters.actorId)) {
        clauses.push({ actor: new Types.ObjectId(filters.actorId) });
      } else {
        clauses.push({ 'meta.actorToken': fingerprintAuditToken(filters.actorId) });
      }
    }
    if (filters.public !== undefined) {
      clauses.push({ 'meta.public': filters.public });
    }
    if (filters.ip) {
      clauses.push({ 'meta.ip': filters.ip });
    }
    if (filters.from || filters.to) {
      const createdAt: Record<string, Date> = {};
      if (filters.from) createdAt.$gte = filters.from;
      if (filters.to) createdAt.$lte = filters.to;
      clauses.push({ createdAt });
    }

    const query: FilterQuery<IAuditLog> = clauses.length === 1 ? clauses[0] : { $and: clauses };

    const [items, total] = await Promise.all([
      AuditLog.find(query)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean<IAuditLog[]>(),
      AuditLog.countDocuments(query),
    ]);

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /** Alias for {@link listVerificationEvents}. */
  async listVerificationAudit(
    filters: VerificationAuditQuery = {},
  ): Promise<VerificationAuditPage> {
    return this.listVerificationEvents(filters);
  }
}

export const auditService = new AuditService();
export default auditService;
