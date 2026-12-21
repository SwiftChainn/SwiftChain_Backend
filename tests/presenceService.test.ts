jest.mock('../src/models/EventCorrelation', () => ({
  __esModule: true,
  default: { findOne: jest.fn() },
}));

jest.mock('../src/models/Delivery', () => ({
  Delivery: { find: jest.fn() },
}));

import EventCorrelation from '../src/models/EventCorrelation';
import { PresenceService } from '../src/sockets/presenceService';

describe('PresenceService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('derives on-chain activity status families', () => {
    const service = new PresenceService();
    expect(service.deriveActivityStatus('escrow_locked')).toBe('awaiting_release');
    expect(service.deriveActivityStatus('escrow_released')).toBe('released');
    expect(service.deriveActivityStatus('dispute_opened')).toBe('disputed');
    expect(service.deriveActivityStatus('reputation_updated')).toBe('reputation_updated');
  });

  it('falls back to unknown when activity lookup fails', async () => {
    (EventCorrelation.findOne as unknown as jest.Mock).mockImplementation(() => ({
      sort: () => ({ lean: () => Promise.reject(new Error('database unavailable')) }),
    }));
    const service = new PresenceService();
    await expect(service.getActivityStatus('delivery-1')).resolves.toBe('unknown');
  });

  it('returns presence online/offline and pushes activity updates', async () => {
    const service = new PresenceService();
    jest.spyOn(service, 'getActivityStatus').mockResolvedValue('awaiting_release');
    service.markConnected('driver-1');
    await expect(service.getPresence('driver-1', 'delivery-1')).resolves.toMatchObject({
      status: 'online',
      activityStatus: 'awaiting_release',
      schemaVersion: 1,
    });
    service.markDisconnected('driver-1');
    await expect(service.getPresence('driver-1', 'delivery-1')).resolves.toMatchObject({
      status: 'offline',
    });
  });
});
