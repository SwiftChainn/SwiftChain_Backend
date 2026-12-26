import ws from 'k6/ws';
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';
import { API_PREFIX, BASE_URL, deliveries, drivers, SHARED_PASSWORD } from '../lib/config.js';
import { login } from '../lib/authClient.js';

const targetVUs = Number(__ENV.SOCKET_FEED_VUS || 10000);
const connectionDurationMs = Number(__ENV.SOCKET_FEED_DURATION_MS || 60000);
const emitIntervalMs = Number(__ENV.SOCKET_FEED_EMIT_INTERVAL_MS || 3500);
const staggerSeconds = Number(__ENV.SOCKET_FEED_STAGGER_SECONDS || 30);
const socketUrlBase = BASE_URL.replace(/^http/, 'ws').replace(/\/$/, '');
const socketPath = '/socket.io/?EIO=4&transport=websocket';

const frameLatency = new Trend('event_feed_frame_latency_ms', true);
const droppedFrames = new Counter('event_feed_dropped_frames');
const framesSent = new Counter('event_feed_frames_sent');
const framesReceived = new Counter('event_feed_frames_received');
const roomLeaks = new Counter('event_feed_room_leaks');
const connectionFailures = new Counter('event_feed_connection_failures');
const memoryUsage = new Trend('event_feed_memory_usage_mb');
const memorySampleFailures = new Counter('event_feed_memory_sample_failures');

export const options = {
  scenarios: {
    event_feed: {
      executor: 'per-vu-iterations',
      vus: targetVUs,
      iterations: 1,
      maxDuration: '2m',
    },
  },
  thresholds: {
    event_feed_frame_latency_ms: ['p(95)<500'],
    event_feed_dropped_frames: ['count<1'],
    event_feed_frames_sent: ['count>0'],
    event_feed_frames_received: ['count>0'],
    event_feed_room_leaks: ['count<1'],
    event_feed_connection_failures: ['count<1'],
    event_feed_memory_usage_mb: ['max<1024'],
    event_feed_memory_sample_failures: ['count<1'],
  },
};

function sendEvent(socket, event, payload) {
  socket.send(`42${JSON.stringify([event, payload])}`);
}

function recordServerMemory() {
  const response = http.get(`${API_PREFIX}/socket-metrics`);
  if (response.status !== 200) {
    memorySampleFailures.add(1);
    return;
  }

  const rss = response.json('data.memoryUsageBytes.rssMB');
  if (typeof rss !== 'number' || !Number.isFinite(rss)) {
    memorySampleFailures.add(1);
    return;
  }
  memoryUsage.add(rss);
}

export default function () {
  sleep((__VU / targetVUs) * staggerSeconds);

  const index = (__VU - 1) % drivers.length;
  const driver = drivers[index];
  const delivery = deliveries[(__VU - 1) % deliveries.length];
  const token = login(driver.email, SHARED_PASSWORD);
  if (!token) {
    connectionFailures.add(1);
    return;
  }

  const socketUrl = `${socketUrlBase}${socketPath}`;
  const sentLatitudes = new Set();
  let updatesSent = 0;
  let ownFramesReceived = 0;
  let updateInterval;
  let finalized = false;

  const response = ws.connect(socketUrl, { tags: { name: 'event-feed-consumer' } }, (socket) => {
    const finalize = () => {
      if (finalized) return;
      finalized = true;
      if (updateInterval) clearInterval(updateInterval);
      const missing = updatesSent - ownFramesReceived;
      if (missing > 0) droppedFrames.add(missing);
    };

    socket.on('message', (raw) => {
      if (raw === '2') {
        socket.send('3');
        return;
      }
      if (raw.startsWith('0')) {
        socket.send(`40${JSON.stringify({ token })}`);
        return;
      }
      if (raw.startsWith('44')) {
        connectionFailures.add(1);
        socket.close();
        return;
      }
      if (raw.startsWith('40')) {
        sendEvent(socket, 'join_room', `delivery:${delivery.id}`);
        updateInterval = setInterval(() => {
          const sequence = updatesSent + 1;
          const lat = 10 + __VU / 100000 + sequence / 10000000;
          const lng = 20 + __VU / 100000 + sequence / 10000000;
          const capturedAt = Date.now();
          sentLatitudes.add(lat);
          sendEvent(socket, 'driver_location_update', {
            deliveryId: delivery.id,
            lat,
            lng,
            capturedAt,
          });
          updatesSent += 1;
          framesSent.add(1);
        }, emitIntervalMs);
        return;
      }
      if (!raw.startsWith('42')) return;

      let frame;
      try {
        frame = JSON.parse(raw.slice(2));
      } catch (_error) {
        return;
      }
      const [event, payload] = frame;
      if (event !== 'location:update' || !payload) return;
      framesReceived.add(1);

      if (payload.deliveryId !== delivery.id) {
        roomLeaks.add(1);
        return;
      }
      if (payload.driverId === driver.id && sentLatitudes.has(payload.lat)) {
        ownFramesReceived += 1;
        frameLatency.add(Date.now() - payload.capturedAt);
      }
    });

    socket.on('error', () => connectionFailures.add(1));
    socket.on('close', finalize);
    socket.setTimeout(() => {
      if (updateInterval) clearInterval(updateInterval);
      socket.setTimeout(() => {
        finalize();
        socket.close();
      }, 1000);
    }, connectionDurationMs);
  });

  check(response, {
    'event feed websocket connected': (result) => result && result.status === 101,
  });
  if (!response || response.status !== 101) {
    connectionFailures.add(1);
    return;
  }

  sleep(connectionDurationMs / 1000 + 1);
  if (__VU === 1) recordServerMemory();
}
