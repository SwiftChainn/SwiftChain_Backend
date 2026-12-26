jest.mock('../src/sockets/connectionHandler', () => ({
  emitWebhookEvent: jest.fn(),
}));

import crypto from 'crypto';
import { emitWebhookEvent } from '../src/sockets/connectionHandler';
import { webhookSocketBridge } from '../src/services/webhookSocketBridge';
import { IWebhookSubscription } from '../src/models/WebhookSubscription';
import { IWebhookDeliveryAttempt, WebhookDeliveryStatus } from '../src/models/WebhookDeliveryAttempt';
import { isWebhookSocketForMerchant } from '../src/sockets/webhookSocketScope';

const mockedEmit = emitWebhookEvent as jest.MockedFunction<typeof emitWebhookEvent>;

describe('WebhookSocketBridge', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    webhookSocketBridge.clearRateLimits();
  });

  it('does not deliver when the subscription has not opted in', async () => {
    const webhook = {
      merchantId: '507f1f77bcf86cd799439011',
      socketEnabled: false,
      isActive: true,
      secret: 'test-secret',
    } as unknown as IWebhookSubscription;
    const attempt = makeAttempt();

    await expect(webhookSocketBridge.deliver(webhook, attempt, makePayload())).resolves.toBe(false);
    expect(mockedEmit).not.toHaveBeenCalled();
  });

  it('delivers an opted-in event with the HTTP payload signature envelope', async () => {
    const webhook = {
      merchantId: '507f1f77bcf86cd799439011',
      socketEnabled: true,
      isActive: true,
      secret: 'test-secret',
    } as unknown as IWebhookSubscription;
    const attempt = makeAttempt();
    const payload = makePayload();

    await expect(webhookSocketBridge.deliver(webhook, attempt, payload)).resolves.toBe(true);

    expect(mockedEmit).toHaveBeenCalledTimes(1);
    const [merchantId, envelope] = mockedEmit.mock.calls[0];
    expect(merchantId).toBe('507f1f77bcf86cd799439011');
    expect(envelope).toMatchObject({
      event: payload.event,
      deliveryAttempt: {
        id: '507f191e810c19729de860ea',
        attemptNumber: 1,
        status: WebhookDeliveryStatus.PENDING,
      },
    });
    const expectedSignature = `sha256=${crypto
      .createHmac('sha256', 'test-secret')
      .update(JSON.stringify(payload))
      .digest('hex')}`;
    expect((envelope as { signingEnvelope: { signature: string } }).signingEnvelope.signature).toBe(
      expectedSignature,
    );
  });

  it('rate limits repeated bridge deliveries per merchant', async () => {
    const webhook = {
      merchantId: '507f1f77bcf86cd799439011',
      socketEnabled: true,
      isActive: true,
      secret: 'test-secret',
    } as unknown as IWebhookSubscription;

    const results = await Promise.all(
      Array.from({ length: 61 }, () =>
        webhookSocketBridge.deliver(webhook, makeAttempt(), makePayload()),
      ),
    );

    expect(results.filter(Boolean)).toHaveLength(60);
    expect(results.filter((delivered) => !delivered)).toHaveLength(1);
  });

  it('only scopes a socket to its authenticated merchant', () => {
    expect(isWebhookSocketForMerchant('507f1f77bcf86cd799439011', '507f1f77bcf86cd799439011')).toBe(
      true,
    );
    expect(isWebhookSocketForMerchant('507f1f77bcf86cd799439012', '507f1f77bcf86cd799439011')).toBe(
      false,
    );
  });
});

function makeAttempt(): IWebhookDeliveryAttempt {
  return {
    _id: '507f191e810c19729de860ea',
    attempts: 0,
    status: WebhookDeliveryStatus.PENDING,
    maxAttempts: 5,
  } as unknown as IWebhookDeliveryAttempt;
}

function makePayload(): Record<string, unknown> {
  return {
    event: 'delivery.completed',
    schemaVersion: '1.0',
    timestamp: '2026-01-01T00:00:00.000Z',
    data: { deliveryId: '507f1f77bcf86cd799439012' },
  };
}
