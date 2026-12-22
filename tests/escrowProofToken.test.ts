/**
 * Public escrow proof tokens (#362).
 *
 *   POST   /api/v1/escrow/:escrowId/proof-tokens          — issue (participant/admin)
 *   DELETE /api/v1/escrow/:escrowId/proof-tokens/:tokenId — revoke (issuer/admin)
 *   GET    /api/v1/public/escrow-proofs/:token            — no auth, rate limited
 *
 * Runs the real HTTP stack, services and models against MongoMemoryServer.
 * Only the latest-ledger read from Soroban RPC is stubbed.
 */

import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { Express } from 'express';
import type { EscrowVerificationResponse } from '../src/interfaces/escrowVerification';

jest.mock('../src/config/database', () => ({
  connectDatabase: jest.fn(),
}));

jest.mock('../src/config/logger', () => ({
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('../src/config/redis', () => ({
  withLock: jest
    .fn()
    .mockImplementation(async (_resourceKey: string, fn: () => Promise<unknown>) => fn()),
  redisClient: { get: jest.fn(), set: jest.fn() },
}));

// env.ts is read once at import time, so src modules are imported dynamically.
const SIGNING_SECRET = 'escrow-proof-token-test-signing-secret-01';
process.env.ESCROW_VERIFICATION_SIGNING_SECRET = SIGNING_SECRET;
process.env.JWT_SECRET = 'test_secret_at_least_32_characters_long_for_tests';
process.env.RATE_LIMIT_MAX_REQUESTS = '10000';

const CONTRACT_ID = 'CPROOFTOKENCONTRACT00000000000000000000000000000000000001';
const LATEST_LEDGER = 5_000;

let app: Express;
let mongoServer: MongoMemoryServer;
let src: {
  User: typeof import('../src/models/User').default;
  Delivery: typeof import('../src/models/Delivery').default;
  DeliveryStatus: typeof import('../src/models/Delivery').DeliveryStatus;
  Escrow: typeof import('../src/models/Escrow').default;
  EscrowStatus: typeof import('../src/models/Escrow').EscrowStatus;
  EscrowProofToken: typeof import('../src/models/EscrowProofToken').default;
  UserRole: typeof import('../src/interfaces/IUser').UserRole;
  UserStatus: typeof import('../src/interfaces/IUser').UserStatus;
  escrowService: typeof import('../src/services/escrow.service').escrowService;
  EscrowProofTokenService: typeof import('../src/services/escrowProofTokenService').EscrowProofTokenService;
  serialize: typeof import('../src/interfaces/escrowVerification').serializeEscrowVerificationResponse;
  rpcClient: typeof import('../src/services/providers/adapters').defaultSorobanRpcClient;
  createPublicProofLimiter: typeof import('../src/middlewares/rateLimiter').createPublicProofLimiter;
  getPublicEscrowProof: typeof import('../src/controllers/escrowController').getPublicEscrowProof;
  errorHandler: typeof import('../src/middleware/errorHandler');
};

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());

  const [
    appModule,
    user,
    delivery,
    escrow,
    proofToken,
    iUser,
    escrowSvc,
    tokenSvc,
    dto,
    adapters,
    limiter,
    controller,
    errorHandler,
  ] = await Promise.all([
    import('../src/app'),
    import('../src/models/User'),
    import('../src/models/Delivery'),
    import('../src/models/Escrow'),
    import('../src/models/EscrowProofToken'),
    import('../src/interfaces/IUser'),
    import('../src/services/escrow.service'),
    import('../src/services/escrowProofTokenService'),
    import('../src/interfaces/escrowVerification'),
    import('../src/services/providers/adapters'),
    import('../src/middlewares/rateLimiter'),
    import('../src/controllers/escrowController'),
    import('../src/middleware/errorHandler'),
  ]);
  app = appModule.default;
  src = {
    User: user.default,
    Delivery: delivery.default,
    DeliveryStatus: delivery.DeliveryStatus,
    Escrow: escrow.default,
    EscrowStatus: escrow.EscrowStatus,
    EscrowProofToken: proofToken.default,
    UserRole: iUser.UserRole,
    UserStatus: iUser.UserStatus,
    escrowService: escrowSvc.escrowService,
    EscrowProofTokenService: tokenSvc.EscrowProofTokenService,
    serialize: dto.serializeEscrowVerificationResponse,
    rpcClient: adapters.defaultSorobanRpcClient,
    createPublicProofLimiter: limiter.createPublicProofLimiter,
    getPublicEscrowProof: controller.getPublicEscrowProof,
    errorHandler,
  };
  await src.EscrowProofToken.init();
}, 120_000);

beforeEach(() => {
  jest
    .spyOn(src.rpcClient, 'getLatestLedger')
    .mockResolvedValue({ sequence: LATEST_LEDGER } as never);
});

afterEach(async () => {
  jest.restoreAllMocks();
  const collections = mongoose.connection.collections;
  for (const key of Object.keys(collections)) {
    await collections[key].deleteMany({});
  }
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
}, 30_000);

async function login(role?: string): Promise<{ id: string; token: string }> {
  const email = `proof-${crypto.randomUUID()}@example.com`;
  const password = 'SecurePass123!';
  const user = await src.User.create({
    email,
    password,
    firstName: 'Proof',
    lastName: 'Token',
    role: role ?? src.UserRole.USER,
    status: src.UserStatus.ACTIVE,
  });
  const res = await request(app).post('/api/v1/auth/login').send({ email, password });
  if (res.status !== 200) throw new Error(`Login failed: ${res.status}`);
  return { id: String(user._id), token: res.body.data.token as string };
}

/** A delivery owned by `ownerId` with a funded (locked) escrow. */
async function fundedEscrow(ownerId: string): Promise<{ escrowId: string; deliveryId: string }> {
  const delivery = await src.Delivery.create({
    deliveryId: `DLV-PROOF-${crypto.randomUUID()}`,
    trackingNumber: `TRK-PROOF-${crypto.randomUUID()}`,
    userId: ownerId,
    driverId: new Types.ObjectId().toString(),
    status: src.DeliveryStatus.PENDING,
    escrowAmount: 40,
  });
  const escrow = await src.escrowService.recordEscrowFunded({
    contractId: CONTRACT_ID,
    deliveryId: String(delivery._id),
    amount: 40,
    asset: 'XLM',
    fundedBy: 'GPAYERADDRESSFORPROOFTOKENTESTS000000000000000000000000',
    transactionHash: 'proof-token-fund-tx',
    ledger: 4_990,
  });
  return { escrowId: String(escrow._id), deliveryId: String(delivery._id) };
}

async function issue(escrowId: string, token: string): Promise<request.Response> {
  return request(app)
    .post(`/api/v1/escrow/${escrowId}/proof-tokens`)
    .set('Authorization', `Bearer ${token}`);
}

function attestationIsValid(dto: EscrowVerificationResponse): boolean {
  const { attestation, ...unsigned } = dto;
  if (!attestation) return false;
  const expected = crypto
    .createHmac('sha256', SIGNING_SECRET)
    .update(JSON.stringify(unsigned))
    .digest('hex');
  return expected === attestation.signature;
}

describe('POST /api/v1/escrow/:escrowId/proof-tokens', () => {
  it('issues a token and a public URL to a delivery participant', async () => {
    const owner = await login();
    const { escrowId } = await fundedEscrow(owner.id);

    const res = await issue(escrowId, owner.token);

    expect(res.status).toBe(201);
    expect(res.body.data.token).toMatch(/^[A-Za-z0-9_-]+\.[a-f0-9]{64}$/);
    expect(res.body.data.url).toMatch(
      new RegExp(`/api/v1/public/escrow-proofs/${res.body.data.token.replace('.', '\\.')}$`),
    );
    expect(new Date(res.body.data.expiresAt).getTime()).toBeGreaterThan(Date.now());

    const record = await src.EscrowProofToken.findOne({ tokenId: res.body.data.tokenId });
    expect(record).not.toBeNull();
    expect(record!.issuedBy).toBe(owner.id);
    // The token string itself is never persisted.
    expect(JSON.stringify(record!.toObject())).not.toContain(res.body.data.token);
  });

  it('refuses someone who is not a participant', async () => {
    const owner = await login();
    const outsider = await login();
    const { escrowId } = await fundedEscrow(owner.id);

    const res = await issue(escrowId, outsider.token);

    expect(res.status).toBe(403);
    expect(await src.EscrowProofToken.countDocuments()).toBe(0);
  });

  it('requires authentication', async () => {
    const owner = await login();
    const { escrowId } = await fundedEscrow(owner.id);

    const res = await request(app).post(`/api/v1/escrow/${escrowId}/proof-tokens`);

    expect(res.status).toBe(401);
  });

  it('returns 404 for an unknown escrow', async () => {
    const owner = await login();
    const res = await issue(new Types.ObjectId().toString(), owner.token);
    expect(res.status).toBe(404);
  });
});

describe('GET /api/v1/public/escrow-proofs/:token', () => {
  it('returns only the signed payload for a valid token, without authentication', async () => {
    const owner = await login();
    const { escrowId } = await fundedEscrow(owner.id);
    const issued = (await issue(escrowId, owner.token)).body.data;

    const res = await request(app).get(`/api/v1/public/escrow-proofs/${issued.token}`);

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    const proof = res.body.data as EscrowVerificationResponse;
    // Exactly the versioned DTO: strict schema, nothing extra.
    expect(proof).toStrictEqual(src.serialize(proof));
    expect(Object.keys(proof).sort()).toEqual(
      ['attestation', 'balances', 'proof', 'stale', 'status', 'timestamps', 'version'].sort(),
    );
    expect(proof.status).toBe(src.EscrowStatus.LOCKED);
    expect(proof.proof).toEqual({
      ledger: 4_990,
      transactionHash: 'proof-token-fund-tx',
      confirmationCount: LATEST_LEDGER - 4_990 + 1,
    });
    expect(attestationIsValid(proof)).toBe(true);

    // No participant, delivery or wallet details leak through.
    const body = JSON.stringify(res.body);
    expect(body).not.toContain(owner.id);
    expect(body).not.toContain(escrowId);
    expect(body).not.toContain(CONTRACT_ID);
    expect(body).not.toContain('GPAYERADDRESS');
  });

  it('serves the same immutable payload even after the escrow changes', async () => {
    const owner = await login();
    const { escrowId } = await fundedEscrow(owner.id);
    const issued = (await issue(escrowId, owner.token)).body.data;
    const first = await request(app).get(`/api/v1/public/escrow-proofs/${issued.token}`);

    await src.Escrow.updateOne(
      { _id: escrowId },
      { $set: { status: src.EscrowStatus.RELEASED, releasedAt: new Date() } },
    );
    const second = await request(app).get(`/api/v1/public/escrow-proofs/${issued.token}`);

    expect(second.status).toBe(200);
    expect(second.body.data).toStrictEqual(first.body.data);
  });

  it('rejects an expired token with 410', async () => {
    const owner = await login();
    const { escrowId } = await fundedEscrow(owner.id);
    // Issued two hours ago with a one-minute lifetime.
    const past = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const service = new src.EscrowProofTokenService(
      undefined,
      undefined,
      SIGNING_SECRET,
      60,
      () => past,
    );
    const issued = await service.issue(escrowId, { id: owner.id, role: 'user' });

    const res = await request(app).get(`/api/v1/public/escrow-proofs/${issued.token}`);

    expect(res.status).toBe(410);
    expect(res.body.data ?? null).toBeNull();
  });

  it.each([
    ['a flipped claim', (t: string): string => `${t[0] === 'A' ? 'B' : 'A'}${t.slice(1)}`],
    [
      'a flipped signature',
      (t: string): string => `${t.slice(0, -1)}${t.endsWith('0') ? '1' : '0'}`,
    ],
    ['a missing signature', (t: string): string => t.split('.')[0]],
    ['garbage', (): string => 'not-a-token'],
  ])('rejects a token with %s with 404', async (_label, tamper) => {
    const owner = await login();
    const { escrowId } = await fundedEscrow(owner.id);
    const issued = (await issue(escrowId, owner.token)).body.data;

    const res = await request(app).get(`/api/v1/public/escrow-proofs/${tamper(issued.token)}`);

    expect(res.status).toBe(404);
    expect(res.body.data ?? null).toBeNull();
  });

  it('rejects a token re-signed with another key', async () => {
    const owner = await login();
    const { escrowId } = await fundedEscrow(owner.id);
    const forger = new src.EscrowProofTokenService(
      undefined,
      undefined,
      'a-completely-different-signing-secret-xyz',
    );
    const forged = await forger.issue(escrowId, { id: owner.id, role: 'user' });

    const res = await request(app).get(`/api/v1/public/escrow-proofs/${forged.token}`);

    expect(res.status).toBe(404);
  });

  it('refuses to serve a stored payload that was altered after signing', async () => {
    const owner = await login();
    const { escrowId } = await fundedEscrow(owner.id);
    const issued = (await issue(escrowId, owner.token)).body.data;
    await src.EscrowProofToken.updateOne(
      { tokenId: issued.tokenId },
      { $set: { 'payload.status': src.EscrowStatus.RELEASED } },
    );

    const res = await request(app).get(`/api/v1/public/escrow-proofs/${issued.token}`);

    expect(res.status).toBe(500);
    expect(res.body.data ?? null).toBeNull();
  });

  it('rejects a revoked token with 410', async () => {
    const owner = await login();
    const { escrowId } = await fundedEscrow(owner.id);
    const issued = (await issue(escrowId, owner.token)).body.data;

    const revoke = await request(app)
      .delete(`/api/v1/escrow/${escrowId}/proof-tokens/${issued.tokenId}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(revoke.status).toBe(200);
    expect(revoke.body.data.revokedAt).toBeDefined();

    const res = await request(app).get(`/api/v1/public/escrow-proofs/${issued.token}`);
    expect(res.status).toBe(410);
    expect(res.body.data ?? null).toBeNull();
  });

  it('rate limits requests per IP', async () => {
    const limited = express();
    limited.get('/escrow-proofs/:token', src.createPublicProofLimiter(2), src.getPublicEscrowProof);
    limited.use(src.errorHandler.default);

    const statuses: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      statuses.push((await request(limited).get('/escrow-proofs/not-a-token')).status);
    }

    expect(statuses).toEqual([404, 404, 429]);
  });
});

describe('DELETE /api/v1/escrow/:escrowId/proof-tokens/:tokenId', () => {
  it('lets only the issuer or an admin revoke, and is idempotent', async () => {
    const owner = await login();
    const admin = await login('admin');
    const { escrowId, deliveryId } = await fundedEscrow(owner.id);
    // A second participant of the same delivery (the driver) cannot revoke
    // a token the customer issued.
    const driver = await login();
    await src.Delivery.updateOne({ _id: deliveryId }, { $set: { driverId: driver.id } });
    const issued = (await issue(escrowId, owner.token)).body.data;
    const path = `/api/v1/escrow/${escrowId}/proof-tokens/${issued.tokenId}`;

    const byDriver = await request(app).delete(path).set('Authorization', `Bearer ${driver.token}`);
    expect(byDriver.status).toBe(403);

    const byAdmin = await request(app).delete(path).set('Authorization', `Bearer ${admin.token}`);
    expect(byAdmin.status).toBe(200);
    const again = await request(app).delete(path).set('Authorization', `Bearer ${owner.token}`);
    expect(again.status).toBe(200);
    expect(again.body.data.revokedAt).toBe(byAdmin.body.data.revokedAt);
  });

  it('returns 404 for a token that belongs to another escrow', async () => {
    const owner = await login();
    const { escrowId } = await fundedEscrow(owner.id);
    const issued = (await issue(escrowId, owner.token)).body.data;

    const res = await request(app)
      .delete(`/api/v1/escrow/${new Types.ObjectId().toString()}/proof-tokens/${issued.tokenId}`)
      .set('Authorization', `Bearer ${owner.token}`);

    expect(res.status).toBe(404);
  });
});
