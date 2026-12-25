import { EventFeedService } from '../src/sockets/eventFeedService';
import { DeliveryStatusUpdatedPayload } from '../src/sockets/socket.types';

describe('EventFeedService', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('coalesces repeated in-progress heartbeats into the latest marked frame', () => {
    jest.useFakeTimers();
    const service = new EventFeedService(100);
    const emit = jest.fn();

    service.emitDeliveryStatusUpdated('delivery-1', { deliveryId: 'delivery-1', status: 'in_progress' }, emit);
    service.emitDeliveryStatusUpdated(
      'delivery-1',
      { deliveryId: 'delivery-1', status: 'in_progress', occurredAt: 'latest' },
      emit,
    );

    expect(emit).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(100);

    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenLastCalledWith(
      'delivery-1',
      expect.objectContaining({ occurredAt: 'latest', compacted: true }),
    );
  });

  it('flushes pending state before emitting a terminal transition', () => {
    const service = new EventFeedService(1000);
    const emit = jest.fn();

    service.emitDeliveryStatusUpdated('delivery-1', { deliveryId: 'delivery-1', status: 'in_progress' }, emit);
    service.emitDeliveryStatusUpdated(
      'delivery-1',
      { deliveryId: 'delivery-1', status: 'in_progress', occurredAt: 'latest' },
      emit,
    );
    service.emitDeliveryStatusUpdated(
      'delivery-1',
      { deliveryId: 'delivery-1', status: 'completed', event: 'completed', seq: 4 },
      emit,
    );

    expect(emit.mock.calls.map(([, frame]) => frame.status)).toEqual([
      'in_progress',
      'in_progress',
      'completed',
    ]);
    expect(emit.mock.calls[1][1].compacted).toBe(true);
    expect(emit.mock.calls[2][1].compacted).toBeUndefined();
  });

  it('always emits persisted lifecycle events without compaction', () => {
    const service = new EventFeedService(1000);
    const emit = jest.fn<void, [string, DeliveryStatusUpdatedPayload]>();
    const frame: DeliveryStatusUpdatedPayload = {
      deliveryId: 'delivery-1',
      status: 'in_progress',
      event: 'in_progress',
      seq: 1,
    };

    service.emitDeliveryStatusUpdated('delivery-1', frame, emit);
    service.emitDeliveryStatusUpdated('delivery-1', frame, emit);

    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenNthCalledWith(1, 'delivery-1', frame);
    expect(emit).toHaveBeenNthCalledWith(2, 'delivery-1', frame);
  });
});
