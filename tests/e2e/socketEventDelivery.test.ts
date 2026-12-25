import http from 'http';
import fs from 'fs';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import jwt from 'jsonwebtoken';
import { io as createClient, Socket as ClientSocket } from 'socket.io-client';
import env from '../../src/config/env';
import {
  initializeSocketServer,
  shutdownSocketServer,
  emitOnChainEvent,
} from '../../src/sockets/connectionHandler';
import { Delivery } from '../../src/models/Delivery';
import User from '../../src/models/User';
import { UserRole } from '../../src/interfaces/IUser';

const enabled = process.env.RUN_SOROBAN_E2E === 'true';
const describeStandalone = enabled ? describe : describe.skip;

describeStandalone('standalone socket on-chain event delivery', () => {
  let mongo: MongoMemoryReplSet;
  let server: http.Server;
  let socketServer: ReturnType<typeof initializeSocketServer>;
  let participant: ClientSocket;
  let outsider: ClientSocket;

  beforeAll(async () => {
    const configPath = process.env.SOROBAN_E2E_CONFIG;
    if (!configPath || !fs.existsSync(configPath)) {
      throw new Error('SOROBAN_E2E_CONFIG must point to standalone network configuration');
    }

    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(mongo.getUri());
    server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    socketServer = initializeSocketServer(server);
  });

  afterAll(async () => {
    participant?.disconnect();
    outsider?.disconnect();
    if (socketServer) await shutdownSocketServer(socketServer);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await mongoose.disconnect();
    await mongo.stop();
  });

  it('delivers lock/release/dispute/reputation frames with proof and ordering to participants only', async () => {
    const participantId = new mongoose.Types.ObjectId();
    const outsiderId = new mongoose.Types.ObjectId();
    await User.create([
      { _id: participantId, name: 'Participant', email: 'participant@example.com', password: 'unused', role: UserRole.DRIVER },
      { _id: outsiderId, name: 'Outsider', email: 'outsider@example.com', password: 'unused', role: UserRole.DRIVER },
    ]);
    const delivery = await Delivery.create({
      sender: participantId,
      recipient: participantId,
      trackingNumber: `SOCKET-E2E-${Date.now()}`,
      status: 'pending',
    });

    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Socket server address unavailable');
    const url = `http://127.0.0.1:${address.port}`;
    const participantToken = jwt.sign({ userId: participantId.toString() }, env.JWT_SECRET);
    const outsiderToken = jwt.sign({ userId: outsiderId.toString() }, env.JWT_SECRET);

    participant = createClient(url, { transports: ['websocket'], auth: { token: participantToken } });
    outsider = createClient(url, { transports: ['websocket'], auth: { token: outsiderToken } });
    await Promise.all([onceConnected(participant), onceConnected(outsider)]);
    participant.emit('join_room', `delivery:${delivery._id}`);
    outsider.emit('join_room', `delivery:${delivery._id}`);
    await new Promise((resolve) => setTimeout(resolve, 100));

    const frames: unknown[] = [];
    participant.on('onchain_event', (frame: unknown) => frames.push(frame));
    const outsiderFrames: unknown[] = [];
    outsider.on('onchain_event', (frame: unknown) => outsiderFrames.push(frame));

    const families = [
      'escrow_lock',
      'escrow_release',
      'dispute',
      'reputation',
    ] as const;
    for (const [index, family] of families.entries()) {
      emitOnChainEvent(String(delivery._id), family, {
        sequence: index,
        confirmationStatus: index % 2 === 0 ? 'pending' : 'confirmed',
        proofContext: { transactionHash: `tx-${family}`, ledgerSequence: index + 1 },
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(frames.map((frame) => (frame as { family: string }).family)).toEqual(families);
    expect(frames.every((frame) => (frame as { schemaVersion: number }).schemaVersion === 1)).toBe(true);
    expect(outsiderFrames).toHaveLength(0);
  });
});

function onceConnected(socket: ClientSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.connected) return resolve();
    socket.once('connect', () => resolve());
    socket.once('connect_error', reject);
  });
}
