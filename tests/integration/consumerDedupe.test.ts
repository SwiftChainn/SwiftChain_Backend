import axios from 'axios';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import DeliveryEvent, { DeliveryMilestone } from '../../src/models/DeliveryEvent';
import { IDelivery, DeliveryStatus } from '../../src/models/Delivery';
import { WebhookDeliveryAttempt } from '../../src/models/WebhookDeliveryAttempt';
import { WebhookEvent, WebhookSubscription } from '../../src/models/WebhookSubscription';
import { deliveryService } from '../../src/services/delivery.service';
import { webhookService } from '../../src/services/webhookService';
import { DeliveryStatusUpdatedPayload } from '../../src/sockets/socket.types';
import { emitDeliveryStatusUpdated } from '../../src/sockets/connectionHandler';

jest.mock('axios');
jest.mock('../../src/services/notificationService', () => ({
  notificationService: { notifyDeliveryTransition: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../../src/sockets/connectionHandler', () => ({
  emitDeliveryStatusUpdated: jest.fn(),
}));

const mockedAxios = axios as jest.Mocked<typeof axios>;
const socketEmit = emitDeliveryStatusUpdated as jest.MockedFunction<
  typeof emitDeliveryStatusUpdated
>;

describe('socket and webhook consumer idempotency', () => {
  let mongoServer: MongoMemoryServer;
  const merchantId = new Types.ObjectId().toString();

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await WebhookDeliveryAttempt.init();
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    webhookService.clearPendingBatches();
    await DeliveryEvent.deleteMany({});
    await WebhookSubscription.deleteMany({});
    await WebhookDeliveryAttempt.deleteMany({});
  });

  afterEach(() => {
    webhookService.clearPendingBatches();
  });

  it('deduplicates the same persisted event when both channels reach one consumer', async () => {
    await webhookService.registerWebhook({
      merchantId,
      url: 'https://consumer.example.com/events',
      events: [WebhookEvent.DELIVERY_COMPLETED],
    });
    mockedAxios.post.mockResolvedValue({ status: 200, data: { ok: true } });
    const delivery = makeDelivery();
    const socketFrames: DeliveryStatusUpdatedPayload[] = [];
    socketEmit.mockImplementation((_deliveryId, payload) => socketFrames.push(payload));

    await deliveryService.emitMilestone(
      delivery,
      { name: DeliveryMilestone.COMPLETED, fromStatus: DeliveryStatus.IN_PROGRESS },
      { type: 'system' },
    );

    const webhookPayload = mockedAxios.post.mock.calls[0][1] as Record<string, unknown>;
    const socketPayload = socketFrames[0];
    expect(typeof socketPayload.eventId).toBe('string');
    expect(webhookPayload.eventId).toBe(socketPayload.eventId);

    const processed = new Set<string>();
    const consume = (eventId: string): void => {
      if (!processed.has(eventId)) processed.add(eventId);
    };
    consume(String(socketPayload.eventId));
    consume(String(webhookPayload.eventId));
    expect(processed.size).toBe(1);

    await webhookService.dispatchDeliveryEvent(
      delivery,
      DeliveryStatus.COMPLETED,
      socketPayload.eventId,
    );
    expect(await WebhookDeliveryAttempt.countDocuments({ eventId: socketPayload.eventId })).toBe(1);
    expect(mockedAxios.post).toHaveBeenCalledTimes(1);
  });

  it('keeps the event id stable when the socket channel fails but the webhook succeeds', async () => {
    await webhookService.registerWebhook({
      merchantId,
      url: 'https://consumer.example.com/events',
      events: [WebhookEvent.DELIVERY_COMPLETED],
    });
    mockedAxios.post.mockResolvedValue({ status: 200, data: { ok: true } });
    const delivery = makeDelivery();
    const socketFrames: DeliveryStatusUpdatedPayload[] = [];
    socketEmit.mockImplementation((_deliveryId, payload) => {
      socketFrames.push(payload);
      throw new Error('socket unavailable');
    });

    await deliveryService.emitMilestone(
      delivery,
      { name: DeliveryMilestone.COMPLETED, fromStatus: DeliveryStatus.IN_PROGRESS },
      { type: 'system' },
    );

    const webhookPayload = mockedAxios.post.mock.calls[0][1] as Record<string, unknown>;
    expect(typeof socketFrames[0].eventId).toBe('string');
    expect(webhookPayload.eventId).toBe(socketFrames[0].eventId);
    expect(await WebhookDeliveryAttempt.countDocuments({
      eventId: socketFrames[0].eventId,
      status: 'success',
    })).toBe(1);
  });

  function makeDelivery(): IDelivery {
    return {
      _id: new Types.ObjectId(),
      sender: new Types.ObjectId(merchantId),
      trackingNumber: 'TRK-CONSUMER-DEDUPE',
      status: DeliveryStatus.COMPLETED,
      driverId: 'driver-1',
    } as unknown as IDelivery;
  }
});
