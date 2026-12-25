import logger from '../config/logger';
import { deliveryRoom } from './location.service';
import { ReplayError, ReplayService, replayService } from './replay.service';
import { ReplayErrorPayload, ReplayRequestPayload, TypedSocket } from './socket.types';

/**
 * Register the reconnect-replay handler on a connected socket.
 *
 * Responsibilities (controller layer):
 *   - Listen for `replay_request` from a client that has just reconnected.
 *   - Require an authenticated socket that has re-joined `delivery:<id>`.
 *     Room membership is the authorization boundary: `join_room` only admits
 *     the delivery's participants, so replay never widens what a socket could
 *     have received live.
 *   - Delegate cursor verification and paging to ReplayService.
 *   - Emit `replay_batch` on success or `replay_error` with a stable code.
 *
 * Clients page by re-sending `replay_request` with `nextCursor` until
 * `hasMore` is false.
 *
 * @param socket  - The connected socket.
 * @param service - Replay service; injectable so callers can tune paging.
 */
export function registerReplayHandler(
  socket: TypedSocket,
  service: ReplayService = replayService,
): void {
  socket.on('replay_request', async (payload: ReplayRequestPayload) => {
    const reject = (error: ReplayErrorPayload): void => {
      socket.emit('replay_error', error);
    };

    if (!socket.data.userId) {
      logger.warn(`[ReplayHandler] Unauthenticated replay_request — socketId=${socket.id}`);
      reject({ code: 'UNAUTHENTICATED', message: 'Authentication required' });
      return;
    }

    if (!payload || typeof payload !== 'object' || typeof payload.deliveryId !== 'string') {
      reject({ code: 'INVALID_REQUEST', message: 'deliveryId is required' });
      return;
    }

    const { deliveryId } = payload;

    if (!socket.rooms.has(deliveryRoom(deliveryId))) {
      reject({
        deliveryId,
        code: 'NOT_SUBSCRIBED',
        message: 'Join the delivery room before requesting replay',
      });
      return;
    }

    try {
      const batch = await service.replay({
        deliveryId,
        cursor: payload.cursor,
        limit: payload.limit,
      });
      socket.emit('replay_batch', batch);

      logger.debug(
        `[ReplayHandler] replay_batch sent — delivery=${deliveryId} ` +
          `events=${batch.events.length} hasMore=${batch.hasMore} socketId=${socket.id}`,
      );
    } catch (err) {
      if (err instanceof ReplayError) {
        logger.warn(
          `[ReplayHandler] replay_request refused — delivery=${deliveryId} ` +
            `code=${err.code} socketId=${socket.id}`,
        );
        reject({ deliveryId, code: err.code, message: err.message });
        return;
      }

      logger.error(
        `[ReplayHandler] replay_request failed — delivery=${deliveryId} socketId=${socket.id}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
        { stack: err instanceof Error ? err.stack : undefined },
      );
      reject({ deliveryId, code: 'INTERNAL', message: 'Replay failed; retry shortly' });
    }
  });
}
