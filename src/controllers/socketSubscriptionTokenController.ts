import { Request, Response, NextFunction } from 'express';
import { StatusCodes } from 'http-status-codes';
import type { IUser } from '../interfaces/IUser';
import AppError from '../utils/AppError';
import { sendSuccess } from '../utils/responseWrapper';
import { socketSubscriptionTokenService } from '../services/socketSubscriptionTokenService';
import {
  IssueSocketSubscriptionTokenRequest,
  RotateSocketSubscriptionTokenRequest,
} from '../validators/socketSubscriptionTokenValidator';

function requireUser(req: Request): IUser {
  const user = (req as Request & { user?: IUser }).user;
  if (!user) {
    throw new AppError('Authentication required.', StatusCodes.UNAUTHORIZED);
  }
  return user;
}

export const issueSocketSubscriptionToken = async (
  req: Request<Record<string, string>, unknown, IssueSocketSubscriptionTokenRequest>,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const user = requireUser(req);
    const token = await socketSubscriptionTokenService.issue({
      requesterId: user._id.toString(),
      requesterRole: user.role,
      ...req.body,
    });
    sendSuccess(res, token, 'Socket subscription token issued.', StatusCodes.CREATED);
  } catch (error) {
    next(error);
  }
};

export const revokeSocketSubscriptionToken = async (
  req: Request<Record<string, string>, unknown, { token: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const user = requireUser(req);
    await socketSubscriptionTokenService.revoke(
      req.body.token,
      user._id.toString(),
      user.role,
    );
    sendSuccess(res, null, 'Socket subscription token revoked.', StatusCodes.OK);
  } catch (error) {
    next(error);
  }
};

export const rotateSocketSubscriptionToken = async (
  req: Request<Record<string, string>, unknown, RotateSocketSubscriptionTokenRequest>,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const user = requireUser(req);
    const { previousToken, ...replacement } = req.body;
    const token = await socketSubscriptionTokenService.rotate(
      previousToken,
      user._id.toString(),
      user.role,
      replacement,
    );
    sendSuccess(res, token, 'Socket subscription token rotated.', StatusCodes.CREATED);
  } catch (error) {
    next(error);
  }
};
