import express from 'express';
import request from 'supertest';
import metricsRoutes from '../../src/routes/metricsRoutes';
import { createServer } from 'http';
import { AddressInfo } from 'net';
import { once } from 'events';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { nativeToScVal, rpc, xdr } from '@stellar/stellar-sdk';
import { Server } from 'socket.io';
import { stellarConfig } from '../../src/config/stellar';
import { sorobanService } from '../../src/blockchain/soroban.service';
import { checkIndexerLag } from '../../src/services/monitorService';
import env from '../../src/config/env';
import User from '../../src/models/User';
import { IndexerStatus } from '../../src/models/IndexerStatus';
import { EventPoller } from '../../src/services/eventPoller';
import { registerEventFeed } from '../../src/sockets/eventFeedHandler';
import type { TypedServer } from '../../src/sockets/connectionHandler';
import metrics, { feedMetrics } from '../../src/services/metricsService';
import type { FeedSnapshot } from '../../src/services/operationalMetrics';
import type { FeedFrame } from '../../src/services/eventFeed';

jest.mock('../../src/config/logger', () => ({
  info: jest.fn(),
  debug: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
const topic = 'escrow_funded';
const network = stellarConfig.network;
const contractId = 'CTESTESCROW';
const event = (ledger: number, id: string): rpc.Api.EventResponse =>
  ({
    id,
    ledger,
    txHash: id,
    contractId,
    type: 'contract',
    ledgerClosedAt: '2026-11-25T00:00:00Z',
    topic: [xdr.ScVal.scvSymbol(topic), nativeToScVal(id)],
    value: nativeToScVal({ amount: 100n, asset: 'XLM', funded_by: 'GFUNDER123456' }),
    inSuccessfulContractCall: true,
    pagingToken: id,
  }) as unknown as rpc.Api.EventResponse;

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + condition.toString());
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

it('pauses after a partial RPC page, then replays committed ledgers through the last acknowledged cursor', async () => {
  const db = await MongoMemoryServer.create();
  const http = createServer();
  const io: TypedServer = new Server(http);
  registerEventFeed(io);
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const events = [event(101, 'a')];
  let outage = false;
  let head = 101;
  const app = express();
  app.use('/metrics', metricsRoutes);
  const enabled = env.ENABLE_METRICS;
  env.ENABLE_METRICS = true;
  const threshold = env.INDEXER_LAG_ALERT_THRESHOLD;
  const webhook = env.INDEXER_LAG_WEBHOOK_URL;
  env.INDEXER_LAG_ALERT_THRESHOLD = 1;
  env.INDEXER_LAG_WEBHOOK_URL = '';
  const ledger = jest.spyOn(sorobanService, 'getLatestLedger').mockImplementation(async () => head);
  const handled: string[] = [];
  const poller = new EventPoller({
    network,
    contractId,
    pageSize: 1,
    intervalMs: 50,
    subscriptions: [
      {
        topic,
        eventType: 'escrow',
        handle: async (e): Promise<void> => {
          handled.push(e.txHash);
        },
      },
    ],
    rpc: {
      getLatestLedger: async (): Promise<{ sequence: number }> => ({ sequence: head }),
      getEvents: async ({
        startLedger,
        cursor,
      }): Promise<{ events: rpc.Api.EventResponse[]; cursor: string }> => {
        if (outage && cursor) throw new Error('RPC unavailable');
        const start = cursor ? Number(cursor) : events.findIndex((e) => e.ledger >= startLedger!);
        return {
          events: start < 0 ? [] : events.slice(start, start + 1),
          cursor: String(start + 1),
        };
      },
    },
  });
  let socket: WebSocket | undefined;
  try {
    await mongoose.connect(db.getUri());
    const userId = new mongoose.Types.ObjectId();
    await User.collection.insertOne({
      _id: userId,
      role: 'admin',
      isDeleted: false,
      isActive: true,
      status: 'active',
    });
    const token = jwt.sign({ userId: userId.toString() }, env.JWT_SECRET, { expiresIn: '1h' });
    poller.start();
    await until(() => feedMetrics.get(topic)?.lastEmittedOffset === 101);
    const frames: FeedFrame[] = [];
    const statuses: Array<FeedSnapshot & { alert: boolean }> = [];
    const url =
      'ws://127.0.0.1:' +
      (http.address() as AddressInfo).port +
      '/socket.io/?EIO=4&transport=websocket';
    const ws = (socket = new WebSocket(url));
    let lastAckId = '';
    let acknowledge = true;
    let retryAck: () => void = () => undefined;
    // Node 22 WebSocket speaks Engine.IO v4 directly. Echo the Socket.IO ack id.
    ws.onmessage = ({ data }): void => {
      const packet = String(data);
      if (packet.startsWith('0'))
        ws.send('40/admin/events,' + JSON.stringify({ token, topic, cursor: 100 }));
      if (packet === '2') ws.send('3');
      if (!packet.startsWith('42/admin/events,')) return;
      const index = packet.indexOf('[');
      const [name, payload] = JSON.parse(packet.slice(index));
      if (name === 'event_feed_status') statuses.push(payload);
      if (name === 'event_feed') {
        frames.push(payload);
        const ackId = packet.slice('42/admin/events,'.length, index);
        lastAckId = ackId;
        const ack = (cursor: number): void =>
          ws.send('43/admin/events,' + ackId + JSON.stringify([cursor]));
        if (acknowledge) ack(payload.cursor);
        else retryAck = (): void => ack(payload.cursor);
      }
    };
    await until(() => frames.length === 1 && statuses.at(-1)?.consumerLag === 0);
    outage = true;
    events.push(event(102, 'b'), event(102, 'c'), event(103, 'd'));
    head = 103;
    await until(() => statuses.at(-1)?.paused === true);
    expect(statuses.at(-1)?.alert).toBe(true);
    expect(frames.map((f) => f.cursor)).toEqual([101]);
    expect(await checkIndexerLag()).toMatchObject({ lagLedgers: 2, breached: true });
    expect((await IndexerStatus.findOne({ network }))?.lastProcessedLedger).toBe(101);
    expect(metrics.getIndexerMetricsSnapshot()).toMatchObject({
      lagLedgers: 2,
      ingestionErrorsTotal: expect.any(Number),
    });
    expect(metrics.getIndexerMetricsSnapshot().ingestionErrorsTotal).toBeGreaterThan(0);
    acknowledge = false;
    outage = false;
    await until(() => frames.length === 2);
    const { text: scrape } = await request(app)
      .get('/metrics')
      .set('Authorization', 'Bearer ' + token)
      .expect(200);
    expect(scrape).toContain(
      'contract_call_retries_total{contract="CTESTESCROW",method="getEvents"} ',
    );
    expect(scrape).toContain('event_feed_last_emitted_offset{topic="escrow_funded"} 103');
    expect(scrape).toContain('event_feed_consumer_lag{topic="escrow_funded"} 2');
    expect(scrape).toContain('event_feed_active_consumers{topic="escrow_funded"} 1');
    expect(scrape).toContain('event_feed_delivery_failures_total{topic="escrow_funded"} 0');
    acknowledge = true;
    retryAck();
    await until(() => frames.length === 3 && statuses.at(-1)?.alert === false);
    expect(frames.map((f) => f.cursor)).toEqual([101, 102, 103]);
    expect(frames.map((f) => f.events.map((e) => e.transactionHash))).toEqual([
      ['a'],
      ['b', 'c'],
      ['d'],
    ]);
    expect(handled).toEqual(['a', 'b', 'c', 'd']);
    expect(metrics.getIndexerMetricsSnapshot()).toMatchObject({
      lagLedgers: 0,
      lastProcessedLedger: 103,
    });
    expect(statuses.at(-1)).toMatchObject({ paused: false, consumerLag: 0, alert: false });
    expect(await checkIndexerLag()).toMatchObject({ lagLedgers: 0, breached: false });
    // A wrong ack must not advance the cursor. The next cycle retries it.
    acknowledge = false;
    events.push(event(104, 'e'));
    head = 104;
    await until(() => frames.length === 4);
    acknowledge = true;
    ws.send('43/admin/events,' + lastAckId + '[103]');
    await until(() => frames.length === 5 && statuses.at(-1)?.consumerLag === 0);
    expect(frames.slice(3).map((f) => f.cursor)).toEqual([104, 104]);
    expect(await metrics.render()).toContain(
      'event_feed_delivery_failures_total{topic="escrow_funded"} 1',
    );
    ws.close();
    await until(() => feedMetrics.get(topic)?.activeConsumers === 0);
    expect(await metrics.render()).toContain(
      'event_feed_active_consumers{topic="escrow_funded"} 0',
    );
  } finally {
    poller.stop();
    ledger.mockRestore();
    env.ENABLE_METRICS = enabled;
    env.INDEXER_LAG_ALERT_THRESHOLD = threshold;
    env.INDEXER_LAG_WEBHOOK_URL = webhook;
    socket?.close();
    await io.close();
    await mongoose.disconnect();
    await db.stop();
  }
});
