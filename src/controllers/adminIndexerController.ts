import { NextFunction, Request, Response } from 'express';
import { StatusCodes } from 'http-status-codes';
import { getDryRunPoller } from '../services/eventPoller';
import { sendError, sendSuccess } from '../utils/responseWrapper';
import logger from '../config/logger';

export class AdminIndexerController {
  public async dryRun(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { fromLedger, toLedger, maxPreview } = (req.body ?? {}) as {
        fromLedger?: unknown;
        toLedger?: unknown;
        maxPreview?: unknown;
      };

      const parseOptInt = (value: unknown, name: string): number | undefined => {
        if (value === undefined || value === null) return undefined;
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
          throw new Error(`${name} must be a non-negative integer`);
        }
        return value;
      };

      let from: number | undefined;
      let to: number | undefined;
      let limit: number | undefined;
      try {
        from = parseOptInt(fromLedger, 'fromLedger');
        to = parseOptInt(toLedger, 'toLedger');
        limit = parseOptInt(maxPreview, 'maxPreview');
      } catch (err) {
        sendError(res, (err as Error).message, StatusCodes.BAD_REQUEST);
        return;
      }

      if (from !== undefined && to !== undefined && from > to) {
        sendError(
          res,
          'fromLedger must be less than or equal to toLedger',
          StatusCodes.BAD_REQUEST,
        );
        return;
      }

      const poller = getDryRunPoller();
      if (!poller) {
        sendError(
          res,
          'Indexer poller is not configured (ESCROW_CONTRACT_ID missing)',
          StatusCodes.SERVICE_UNAVAILABLE,
        );
        return;
      }

      const preview = await poller.dryRunPoll({
        fromLedger: from,
        toLedger: to,
        maxPreview: limit,
      });

      sendSuccess(res, preview, 'Indexer dry-run completed successfully', StatusCodes.OK);
    } catch (error) {
      logger.error(
        `[AdminIndexerController] dryRun error: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      next(error);
    }
  }
}

export const adminIndexerController = new AdminIndexerController();
export default adminIndexerController;
