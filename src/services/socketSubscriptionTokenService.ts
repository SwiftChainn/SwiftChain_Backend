import crypto from 'crypto';
import jwt, { TokenExpiredError, type JwtPayload } from 'jsonwebtoken';
import { StatusCodes } from 'http-status-codes';
import { Types } from 'mongoose';
import { redisClient } from '../config/redis';
import env from '../config/env';
import logger from '../config/logger';
import User from '../models/User';
import { chatMessageService } from '../sockets/chatMessage.service';
import { UserRole } from '../interfaces/IUser';
import { SOCKET_EVENT_TOPICS, type SocketEventTopic } from '../sockets/topics';
import AppError from '../utils/AppError';

const TOKEN_PREFIX = 'sst1.';
const TOKEN_ISSUER = 'swiftchain';
const TOKEN_AUDIENCE = 'socket-subscription';
const REVOKED_TOKEN_PREFIX = 'socket-subscription:revoked:';

interface SubscriptionClaims {
  userId: string;
  tokenUse: 'socket_subscription';
  jti: string;
  topics: SocketEventTopic[];
  rooms: string[];
  exp: number;
}

export interface IssuedSubscriptionToken {
  token: string;
  expiresAt: string;
  tokenId: string;
}

export interface IssueSubscriptionTokenInput {
  requesterId: string;
  requesterRole: UserRole;
  userId?: string;
  topics: SocketEventTopic[];
  rooms: string[];
  expiresInSeconds?: number;
}

export class SocketSubscriptionTokenError extends Error {
  public readonly statusCode: number;

  constructor(
    public readonly code:
      | 'SUBSCRIPTION_TOKEN_INVALID'
      | 'SUBSCRIPTION_TOKEN_EXPIRED'
      | 'SUBSCRIPTION_TOKEN_REVOKED'
      | 'SUBSCRIPTION_REVOCATION_UNAVAILABLE',
    message: string,
  ) {
    super(message);
    this.name = 'SocketSubscriptionTokenError';
    this.statusCode =
      code === 'SUBSCRIPTION_REVOCATION_UNAVAILABLE'
        ? StatusCodes.SERVICE_UNAVAILABLE
        : StatusCodes.UNAUTHORIZED;
    Object.setPrototypeOf(this, SocketSubscriptionTokenError.prototype);
  }
}

export class SocketSubscriptionTokenService {
  async issue(input: IssueSubscriptionTokenInput): Promise<IssuedSubscriptionToken> {
    const userId = input.userId ?? input.requesterId;
    if (userId !== input.requesterId && input.requesterRole !== UserRole.ADMIN) {
      throw new AppError('Only admins may issue a token for another user.', StatusCodes.FORBIDDEN);
    }

    if (!Types.ObjectId.isValid(userId)) {
      throw new AppError('userId must be a valid user id.', StatusCodes.BAD_REQUEST);
    }

    if (userId !== input.requesterId) {
      const target = await User.findById(userId).select('status');
      if (!target || target.status !== 'active') {
        throw new AppError('The token user is missing or inactive.', StatusCodes.NOT_FOUND);
      }
    }

    const topics = [...new Set(input.topics)];
    const rooms = [...new Set(input.rooms)];
    if (topics.length === 0 || topics.some((topic) => !SOCKET_EVENT_TOPICS.includes(topic))) {
      throw new AppError('At least one supported socket topic is required.', StatusCodes.BAD_REQUEST);
    }
    if (rooms.length === 0) {
      throw new AppError('At least one delivery room is required.', StatusCodes.BAD_REQUEST);
    }

    for (const room of rooms) {
      const match = /^delivery:([a-f\d]{24})$/i.exec(room);
      if (!match) {
        throw new AppError('Only delivery rooms may be requested.', StatusCodes.BAD_REQUEST);
      }
      if (!(await chatMessageService.canAccessDelivery(userId, match[1]))) {
        throw new AppError('The token user cannot access a requested room.', StatusCodes.FORBIDDEN);
      }
    }

    const expiresInSeconds =
      input.expiresInSeconds ?? env.SOCKET_SUBSCRIPTION_TOKEN_DEFAULT_TTL_SECONDS;
    if (
      expiresInSeconds < 30 ||
      expiresInSeconds > env.SOCKET_SUBSCRIPTION_TOKEN_MAX_TTL_SECONDS
    ) {
      throw new AppError(
        `expiresInSeconds must be between 30 and ${env.SOCKET_SUBSCRIPTION_TOKEN_MAX_TTL_SECONDS}.`,
        StatusCodes.BAD_REQUEST,
      );
    }

    this.assertRedisReady();
    const tokenId = crypto.randomUUID();
    const signed = jwt.sign(
      { userId, tokenUse: 'socket_subscription', jti: tokenId, topics, rooms },
      env.JWT_SECRET,
      {
        expiresIn: expiresInSeconds,
        issuer: TOKEN_ISSUER,
        audience: TOKEN_AUDIENCE,
      },
    );
    const claims = this.decode(`${TOKEN_PREFIX}${signed}`);

    return {
      token: `${TOKEN_PREFIX}${signed}`,
      expiresAt: new Date(claims.exp * 1000).toISOString(),
      tokenId,
    };
  }

  async verifyConnectionToken(token: string): Promise<SubscriptionClaims> {
    const claims = this.decode(token);
    this.assertRedisReady();
    try {
      if (await redisClient.exists(`${REVOKED_TOKEN_PREFIX}${claims.jti}`)) {
        throw new SocketSubscriptionTokenError(
          'SUBSCRIPTION_TOKEN_REVOKED',
          'Subscription token has been revoked.',
        );
      }
    } catch (error) {
      if (error instanceof SocketSubscriptionTokenError) throw error;
      logger.error(
        `[SocketSubscriptionTokenService] Revocation lookup failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw new SocketSubscriptionTokenError(
        'SUBSCRIPTION_REVOCATION_UNAVAILABLE',
        'Subscription token revocation cannot be verified.',
      );
    }
    return claims;
  }

  async revoke(
    token: string,
    requesterId: string,
    requesterRole: UserRole,
  ): Promise<void> {
    const claims = await this.verifyConnectionToken(token);
    this.assertTokenOwner(claims, requesterId, requesterRole);
    await this.addToDenyList(claims);
  }

  async rotate(
    oldToken: string,
    requesterId: string,
    requesterRole: UserRole,
    replacement: Omit<IssueSubscriptionTokenInput, 'requesterId' | 'requesterRole'>,
  ): Promise<IssuedSubscriptionToken> {
    const claims = await this.verifyConnectionToken(oldToken);
    this.assertTokenOwner(claims, requesterId, requesterRole);
    const issued = await this.issue({
      ...replacement,
      userId: replacement.userId ?? claims.userId,
      requesterId,
      requesterRole,
    });
    await this.addToDenyList(claims);
    return issued;
  }

  private decode(token: string): SubscriptionClaims {
    if (!token.startsWith(TOKEN_PREFIX)) {
      throw new SocketSubscriptionTokenError(
        'SUBSCRIPTION_TOKEN_INVALID',
        'Subscription token format is invalid.',
      );
    }

    try {
      const decoded = jwt.verify(token.slice(TOKEN_PREFIX.length), env.JWT_SECRET, {
        issuer: TOKEN_ISSUER,
        audience: TOKEN_AUDIENCE,
      }) as JwtPayload & Partial<SubscriptionClaims>;
      if (
        decoded.tokenUse !== 'socket_subscription' ||
        typeof decoded.userId !== 'string' ||
        typeof decoded.jti !== 'string' ||
        typeof decoded.exp !== 'number' ||
        !Array.isArray(decoded.topics) ||
        !decoded.topics.every((topic) => SOCKET_EVENT_TOPICS.includes(topic as SocketEventTopic)) ||
        !Array.isArray(decoded.rooms) ||
        !decoded.rooms.every((room) => typeof room === 'string')
      ) {
        throw new SocketSubscriptionTokenError(
          'SUBSCRIPTION_TOKEN_INVALID',
          'Subscription token claims are invalid.',
        );
      }
      return decoded as SubscriptionClaims;
    } catch (error) {
      if (error instanceof SocketSubscriptionTokenError) throw error;
      if (error instanceof TokenExpiredError) {
        throw new SocketSubscriptionTokenError(
          'SUBSCRIPTION_TOKEN_EXPIRED',
          'Subscription token has expired.',
        );
      }
      throw new SocketSubscriptionTokenError(
        'SUBSCRIPTION_TOKEN_INVALID',
        'Subscription token signature is invalid.',
      );
    }
  }

  private assertTokenOwner(
    claims: SubscriptionClaims,
    requesterId: string,
    requesterRole: UserRole,
  ): void {
    if (claims.userId !== requesterId && requesterRole !== UserRole.ADMIN) {
      throw new AppError('You cannot manage another user’s subscription token.', StatusCodes.FORBIDDEN);
    }
  }

  private assertRedisReady(): void {
    if (redisClient.status !== 'ready') {
      throw new SocketSubscriptionTokenError(
        'SUBSCRIPTION_REVOCATION_UNAVAILABLE',
        'Subscription token revocation service is unavailable.',
      );
    }
  }

  private async addToDenyList(claims: SubscriptionClaims): Promise<void> {
    this.assertRedisReady();
    const ttlSeconds = claims.exp - Math.floor(Date.now() / 1000);
    if (ttlSeconds <= 0) {
      throw new SocketSubscriptionTokenError(
        'SUBSCRIPTION_TOKEN_EXPIRED',
        'Subscription token has expired.',
      );
    }
    try {
      await redisClient.set(`${REVOKED_TOKEN_PREFIX}${claims.jti}`, '1', 'EX', ttlSeconds);
    } catch (error) {
      logger.error(
        `[SocketSubscriptionTokenService] Revocation write failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw new SocketSubscriptionTokenError(
        'SUBSCRIPTION_REVOCATION_UNAVAILABLE',
        'Subscription token revocation could not be persisted.',
      );
    }
  }
}

export const socketSubscriptionTokenService = new SocketSubscriptionTokenService();
