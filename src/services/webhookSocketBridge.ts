import crypto from 'crypto';
import env from '../config/env';
import logger from '../config/logger';
import { IWebhookDeliveryAttempt } from '../models/WebhookDeliveryAttempt';
import { IWebhookSubscription } from '../models/WebhookSubscription';
import { emitWebhookEvent } from '../sockets/connectionHandler';

export interface WebhookSocketEnvelope {
  event: string;
  schemaVersion: string;
  timestamp: string;
  data: Record<string, unknown>;
  deliveryAttempt: {
    id: string;
    attemptNumber: number;
    status: string;
    maxAttempts: number;
  };
  signingEnvelope: {
    algorithm: 'HMAC-SHA256';
    header: 'X-SwiftChain-Signature';
    signature: string;
  };
}

interface RateWindow {
  startedAt: number;
  count: number;
}

export class WebhookSocketBridge {
  private readonly rateWindows = new Map<string, RateWindow>();

  async deliver(
    webhook: IWebhookSubscription,
    attempt: IWebhookDeliveryAttempt,
    payload: Record<string, unknown>,
  ): Promise<boolean> {
    if (!webhook.socketEnabled || !webhook.isActive) return false;

    const merchantId = String(webhook.merchantId);
    if (!this.consumeRateLimit(merchantId)) {
      logger.warn(`[WebhookSocketBridge] Rate limit exceeded merchant=${merchantId}`);
      return false;
    }

    const body = JSON.stringify(payload);
    const envelope: WebhookSocketEnvelope = {
      event: String(payload.event),
      schemaVersion: String(payload.schemaVersion),
      timestamp: String(payload.timestamp),
      data: (payload.data as Record<string, unknown>) ?? {},
      deliveryAttempt: {
        id: String(attempt._id),
        attemptNumber: attempt.attempts + 1,
        status: attempt.status,
        maxAttempts: attempt.maxAttempts,
      },
      signingEnvelope: {
        algorithm: 'HMAC-SHA256',
        header: 'X-SwiftChain-Signature',
        signature: this.sign(body, webhook.secret),
      },
    };

    emitWebhookEvent(merchantId, envelope);
    return true;
  }

  clearRateLimits(): void {
    this.rateWindows.clear();
  }

  private sign(body: string, secret: string): string {
    return `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
  }

  private consumeRateLimit(merchantId: string): boolean {
    const now = Date.now();
    const window = this.rateWindows.get(merchantId);
    if (!window || now - window.startedAt >= env.WEBHOOK_SOCKET_RATE_LIMIT_WINDOW_MS) {
      this.rateWindows.set(merchantId, { startedAt: now, count: 1 });
      return true;
    }
    if (window.count >= env.WEBHOOK_SOCKET_RATE_LIMIT_MAX) return false;
    window.count += 1;
    return true;
  }
}

export const webhookSocketBridge = new WebhookSocketBridge();
