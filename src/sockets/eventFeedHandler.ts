import jwt from 'jsonwebtoken';
import env from '../config/env';
import { EventFeed, isFeedAdmin } from '../services/eventFeed';
import type { TypedServer } from './connectionHandler';

export function registerEventFeed(io: TypedServer): void {
  const channel = io.of('/admin/events');
  channel.use(async (socket, next) => {
    try {
      const { token, topic, cursor = 0 } = socket.handshake.auth;
      const claims = jwt.verify(token, env.JWT_SECRET);
      if (
        typeof claims !== 'string' &&
        typeof claims.userId === 'string' &&
        claims.exp &&
        typeof topic === 'string' &&
        EventFeed.find(topic) &&
        Number.isSafeInteger(cursor) &&
        cursor >= 0 &&
        (await isFeedAdmin(claims.userId))
      ) {
        socket.data.userId = claims.userId;
        socket.data.tokenExp = claims.exp * 1000;
        return next();
      }
    } catch {
      // Treat malformed credentials and unavailable user records identically.
    }
    next(new Error('Feed access denied'));
  });
  channel.on('connection', (socket) => {
    const { topic, cursor = 0 } = socket.handshake.auth;
    const feed = EventFeed.find(topic);
    const { tokenExp: expires, userId } = socket.data;
    if (!feed || !expires || !userId) {
      socket.disconnect();
      return;
    }
    const timeout = setTimeout(() => socket.disconnect(), Math.max(0, expires - Date.now()));
    const unsubscribe = feed.subscribe({
      cursor,
      status: (metrics) =>
        socket.emit('event_feed_status', {
          topic,
          ...metrics,
          alert: metrics.paused || metrics.consumerLag > 0,
        }),
      send: async (frame) => {
        if (Date.now() >= expires || !(await isFeedAdmin(userId))) {
          socket.disconnect();
          throw new Error('Feed access expired');
        }
        return socket.timeout(5000).emitWithAck('event_feed', frame);
      },
    });
    socket.once('disconnect', () => {
      clearTimeout(timeout);
      unsubscribe();
    });
  });
}
