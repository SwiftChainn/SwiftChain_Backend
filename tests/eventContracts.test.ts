import { decodeEvent, encodeEvent } from '../src/sockets/eventContracts';

describe('socket event contracts', () => {
  it('adds a schema version without reordering existing fields', () => {
    const payload = encodeEvent('delivery_status_updated', {
      deliveryId: 'delivery-1',
      status: 'completed',
    });
    expect(payload).toEqual({
      deliveryId: 'delivery-1',
      status: 'completed',
      schemaVersion: 1,
    });
  });

  it('decodes legacy payloads and preserves forward-compatible fields', () => {
    const legacy = decodeEvent('delivery_status_updated', {
      deliveryId: 'delivery-1',
      status: 'completed',
    });
    expect(legacy.schemaVersion).toBe(1);

    const forward = decodeEvent('delivery_status_updated', {
      deliveryId: 'delivery-1',
      status: 'completed',
      schemaVersion: 99,
      futureField: 'preserved',
    });
    expect(forward.schemaVersion).toBe(99);
    expect(forward.futureField).toBe('preserved');
  });
});
