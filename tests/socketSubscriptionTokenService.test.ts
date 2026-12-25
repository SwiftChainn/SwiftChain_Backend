import { Types } from 'mongoose';
import jwt from 'jsonwebtoken';
import { UserRole } from '../src/interfaces/IUser';
import type { SocketEventTopic } from '../src/sockets/topics';

jest.mock('../src/config/redis', () => ({
  redisClient: {
    status: 'ready',
    exists: jest.fn().mockResolvedValue(0),
    set: jest.fn().mockResolvedValue('OK'),
  },
}));

jest.mock('../src/sockets/chatMessage.service', () => ({
  chatMessageService: { canAccessDelivery: jest.fn().mockResolvedValue(true) },
}));

import { redisClient } from '../src/config/redis';
import {
  SocketSubscriptionTokenError,
  SocketSubscriptionTokenService,
} from '../src/services/socketSubscriptionTokenService';
import env from '../src/config/env';

const redis = redisClient as unknown as {
  exists: jest.Mock;
  set: jest.Mock;
};

describe('SocketSubscriptionTokenService', () => {
  const service = new SocketSubscriptionTokenService();
  const userId = new Types.ObjectId().toString();
  const room = `delivery:${new Types.ObjectId().toString()}`;
  const input = {
    requesterId: userId,
    requesterRole: UserRole.USER,
    topics: ['delivery_status_updated', 'message'] as SocketEventTopic[],
    rooms: [room],
    expiresInSeconds: 120,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    redis.exists.mockResolvedValue(0);
    redis.set.mockResolvedValue('OK');
  });

  it('issues a short-lived token bound to the requested topics and rooms', async () => {
    const issued = await service.issue(input);
    const claims = await service.verifyConnectionToken(issued.token);

    expect(issued.expiresAt).toBeTruthy();
    expect(claims.userId).toBe(userId);
    expect(claims.topics).toEqual(['delivery_status_updated', 'message']);
    expect(claims.rooms).toEqual([room]);
  });

  it('rejects expired and revoked tokens at connection verification', async () => {
    const expired = `sst1.${jwt.sign(
      {
        userId,
        tokenUse: 'socket_subscription',
        jti: 'expired-token',
        topics: ['message'],
        rooms: [room],
        exp: Math.floor(Date.now() / 1000) - 1,
      },
      env.JWT_SECRET,
      { issuer: 'swiftchain', audience: 'socket-subscription' },
    )}`;
    await expect(service.verifyConnectionToken(expired)).rejects.toMatchObject({
      code: 'SUBSCRIPTION_TOKEN_EXPIRED',
    });

    const issued = await service.issue(input);
    redis.exists.mockResolvedValueOnce(1);
    await expect(service.verifyConnectionToken(issued.token)).rejects.toMatchObject({
      code: 'SUBSCRIPTION_TOKEN_REVOKED',
    });
  });

  it('revokes the prior token when rotating its scope', async () => {
    const issued = await service.issue(input);
    const rotated = await service.rotate(
      issued.token,
      userId,
      UserRole.USER,
      { topics: ['message'], rooms: [room], expiresInSeconds: 120 },
    );

    expect(await service.verifyConnectionToken(rotated.token)).toMatchObject({
      topics: ['message'],
      rooms: [room],
    });
    expect(redis.set).toHaveBeenCalledTimes(1);
    redis.exists.mockResolvedValueOnce(1);
    await expect(service.verifyConnectionToken(issued.token)).rejects.toMatchObject({
      code: 'SUBSCRIPTION_TOKEN_REVOKED',
    });
  });
});
