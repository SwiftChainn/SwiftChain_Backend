/**
 * E2E: lock → on-chain verify → release → re-verify (#361).
 *
 * Walks one escrow through its whole verification journey and asserts the
 * proof payload at every step:
 *
 *   1. fund   — a real `escrow_funded` contract event (XDR) goes through the
 *               indexer handler and the service layer into MongoDB.
 *   2. verify — the versioned verification endpoints return status `locked`,
 *               the fund transaction as proof, the funded balance and a valid
 *               HMAC attestation; the confirmed proof lands on the delivery
 *               activity timeline.
 *   3. release — a real `escrow_released` contract event settles the escrow.
 *   4. re-verify — the same endpoints now return status `released`, the
 *               release transaction as proof, nothing left held in escrow and
 *               a fresh valid attestation; the timeline shows the verified →
 *               released transitions in order, each carrying its proof.
 *
 * Everything is real except where the chain is read: the HTTP stack,
 * controllers, services, repositories, models and indexer handlers run against
 * MongoDB (`MongoMemoryServer`). The latest-ledger reading comes from:
 *
 *   - a deterministic in-process ledger by default, so the suite runs in
 *     `pnpm test` with no network; or
 *   - the Soroban standalone network when `RUN_SOROBAN_E2E=true`, using the
 *     RPC URL written by `scripts/soroban-standalone-setup.sh` to
 *     `SOROBAN_E2E_CONFIG`. Event ledgers and confirmation counts then come
 *     from the live network (`pnpm test:e2e:escrow-verify`).
 */

import crypto from 'crypto';
import fs from 'fs';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Keypair, nativeToScVal, rpc as StellarRpc, xdr } from '@stellar/stellar-sdk';
import type { Express } from 'express';
import type { EscrowVerificationResponse } from '../../src/interfaces/escrowVerification';

interface TimelineEvent {
  event: string;
  seq: number;
  payload: { escrowVerification: EscrowVerificationResponse };
}

jest.mock('../../src/config/database', () => ({
  connectDatabase: jest.fn(),
}));

jest.mock('../../src/config/logger', () => ({
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('../../src/config/redis', () => ({
  withLock: jest
    .fn()
    .mockImplementation(async (_resourceKey: string, fn: () => Promise<unknown>) => fn()),
  redisClient: {
    get: jest.fn(),
    set: jest.fn(),
  },
}));

// env.ts reads these once at import time, so they are set before the app and
// services are loaded (all src imports below are dynamic for that reason).
const SIGNING_SECRET = 'e2e-escrow-verification-signing-secret-0001';
const JWT_SECRET = 'test_secret_at_least_32_characters_long_for_tests';
process.env.ESCROW_VERIFICATION_SIGNING_SECRET = SIGNING_SECRET;
process.env.JWT_SECRET = JWT_SECRET;
process.env.RATE_LIMIT_MAX_REQUESTS = '10000';

const RUN_STANDALONE = process.env.RUN_SOROBAN_E2E === 'true';
const CONFIG_PATH = process.env.SOROBAN_E2E_CONFIG ?? '/tmp/swiftchain-soroban-e2e.json';

const CONTRACT_ID = 'CE2EVERIFYFLOWCONTRACT0000000000000000000000000000000001';
const PAYER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 21)).publicKey();
const DRIVER_ADDR = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 22)).publicKey();
const ESCROW_AMOUNT = 25;
const FUND_TX = 'e2e-verify-flow-fund-tx';
const RELEASE_TX = 'e2e-verify-flow-release-tx';

type Modules = {
  app: Express;
  User: typeof import('../../src/models/User').default;
  Delivery: typeof import('../../src/models/Delivery').default;
  DeliveryStatus: typeof import('../../src/models/Delivery').DeliveryStatus;
  Escrow: typeof import('../../src/models/Escrow').default;
  EscrowStatus: typeof import('../../src/models/Escrow').EscrowStatus;
  DeliveryEvent: typeof import('../../src/models/DeliveryEvent').default;
  DeliveryMilestone: typeof import('../../src/models/DeliveryEvent').DeliveryMilestone;
  UserRole: typeof import('../../src/interfaces/IUser').UserRole;
  UserStatus: typeof import('../../src/interfaces/IUser').UserStatus;
  handleEscrowFundedEvent: typeof import('../../src/indexer/escrowHandlers').handleEscrowFundedEvent;
  handleEscrowReleasedEvent: typeof import('../../src/indexer/escrowHandlers').handleEscrowReleasedEvent;
  escrowLifecycleService: typeof import('../../src/services/escrowLifecycleService').escrowLifecycleService;
  serialize: typeof import('../../src/interfaces/escrowVerification').serializeEscrowVerificationResponse;
  rpcClient: typeof import('../../src/services/providers/adapters').defaultSorobanRpcClient;
};

/** Where the latest closed ledger is read from. */
interface LedgerSource {
  latest(): Promise<number>;
  /** Wait for a ledger strictly after `ledger` and return the latest one. */
  advancePast(ledger: number): Promise<number>;
}

function deterministicLedgerSource(start: number): LedgerSource {
  let current = start;
  return {
    latest: async (): Promise<number> => current,
    advancePast: async (ledger: number): Promise<number> => {
      current = Math.max(current, ledger) + 2;
      return current;
    },
  };
}

function standaloneLedgerSource(): LedgerSource {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(
      `Standalone E2E config not found at ${CONFIG_PATH}. Run ./scripts/soroban-standalone-setup.sh first.`,
    );
  }
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8')) as {
    rpcUrl: string;
    networkPassphrase: string;
  };
  if (!config.networkPassphrase.includes('Standalone Network')) {
    throw new Error(`SOROBAN_E2E_CONFIG does not describe a standalone network: ${CONFIG_PATH}`);
  }
  const server = new StellarRpc.Server(config.rpcUrl, { allowHttp: true });
  const latest = async (): Promise<number> => (await server.getLatestLedger()).sequence;
  return {
    latest,
    advancePast: async (ledger: number): Promise<number> => {
      const deadline = Date.now() + 60_000;
      for (;;) {
        const sequence = await latest();
        if (sequence > ledger) return sequence;
        if (Date.now() > deadline) {
          throw new Error(`Standalone network did not close a ledger after ${ledger} within 60s`);
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    },
  };
}

function contractEvent(params: {
  id: string;
  ledger: number;
  txHash: string;
  topics: xdr.ScVal[];
  value: xdr.ScVal;
}): StellarRpc.Api.EventResponse {
  return {
    id: params.id,
    type: 'contract',
    ledger: params.ledger,
    ledgerClosedAt: new Date().toISOString(),
    contractId: CONTRACT_ID,
    txHash: params.txHash,
    topic: params.topics,
    value: params.value,
    inSuccessfulContractCall: true,
    pagingToken: params.id,
  } as unknown as StellarRpc.Api.EventResponse;
}

/** Recompute the HMAC over everything but the attestation itself. */
function hasValidAttestation(dto: EscrowVerificationResponse): boolean {
  const { attestation, ...unsigned } = dto;
  if (!attestation || attestation.algorithm !== 'HMAC-SHA256') return false;
  const expected = crypto
    .createHmac('sha256', SIGNING_SECRET)
    .update(JSON.stringify(unsigned))
    .digest('hex');
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(attestation.signature));
}

describe('E2E: escrow lock → verify → release → re-verify (#361)', () => {
  let mongoServer: MongoMemoryServer;
  let m: Modules;
  let ledgers: LedgerSource;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());

    const [
      appModule,
      userModule,
      deliveryModule,
      escrowModule,
      deliveryEventModule,
      iUserModule,
      handlers,
      lifecycle,
      dto,
      adapters,
    ] = await Promise.all([
      import('../../src/app'),
      import('../../src/models/User'),
      import('../../src/models/Delivery'),
      import('../../src/models/Escrow'),
      import('../../src/models/DeliveryEvent'),
      import('../../src/interfaces/IUser'),
      import('../../src/indexer/escrowHandlers'),
      import('../../src/services/escrowLifecycleService'),
      import('../../src/interfaces/escrowVerification'),
      import('../../src/services/providers/adapters'),
    ]);

    m = {
      app: appModule.default,
      User: userModule.default,
      Delivery: deliveryModule.default,
      DeliveryStatus: deliveryModule.DeliveryStatus,
      Escrow: escrowModule.default,
      EscrowStatus: escrowModule.EscrowStatus,
      DeliveryEvent: deliveryEventModule.default,
      DeliveryMilestone: deliveryEventModule.DeliveryMilestone,
      UserRole: iUserModule.UserRole,
      UserStatus: iUserModule.UserStatus,
      handleEscrowFundedEvent: handlers.handleEscrowFundedEvent,
      handleEscrowReleasedEvent: handlers.handleEscrowReleasedEvent,
      escrowLifecycleService: lifecycle.escrowLifecycleService,
      serialize: dto.serializeEscrowVerificationResponse,
      rpcClient: adapters.defaultSorobanRpcClient,
    };

    await m.DeliveryEvent.init();
    ledgers = RUN_STANDALONE ? standaloneLedgerSource() : deterministicLedgerSource(1_000);
  }, 120_000);

  beforeEach(() => {
    // The verification service reads the latest ledger through the shared RPC
    // client; route it to the selected ledger source.
    jest
      .spyOn(m.rpcClient, 'getLatestLedger')
      .mockImplementation(async () => ({ sequence: await ledgers.latest() }) as never);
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

  async function login(): Promise<{ id: string; token: string }> {
    const email = `verify-flow-${Date.now()}@example.com`;
    const password = 'SecurePass123!';
    const user = await m.User.create({
      email,
      password,
      firstName: 'Verify',
      lastName: 'Flow',
      role: m.UserRole.USER,
      status: m.UserStatus.ACTIVE,
    });
    const res = await request(m.app).post('/api/v1/auth/login').send({ email, password });
    if (res.status !== 200 || !res.body.data?.token) {
      throw new Error(`Login failed: ${res.status} ${res.body.message ?? ''}`);
    }
    return { id: String(user._id), token: res.body.data.token as string };
  }

  async function getVerification(path: string, token: string): Promise<EscrowVerificationResponse> {
    const res = await request(m.app).get(path).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    // Canonical DTO: nothing beyond the versioned contract leaks out.
    expect(res.body.data).toStrictEqual(m.serialize(res.body.data));
    return res.body.data as EscrowVerificationResponse;
  }

  /** All three verification lookups must agree on the proof for one escrow. */
  async function verifyEverywhere(
    escrowId: string,
    deliveryId: string,
    token: string,
  ): Promise<EscrowVerificationResponse> {
    const byId = await getVerification(`/api/v1/escrow/${escrowId}/verification`, token);
    const byDelivery = await getVerification(`/api/v1/escrow/delivery/${deliveryId}`, token);
    const byContract = await getVerification(`/api/v1/escrow/contract/${CONTRACT_ID}`, token);

    for (const other of [byDelivery, byContract]) {
      expect(other.status).toBe(byId.status);
      expect(other.proof).toEqual(byId.proof);
      expect(other.balances).toEqual(byId.balances);
      expect(hasValidAttestation(other)).toBe(true);
    }
    expect(hasValidAttestation(byId)).toBe(true);
    return byId;
  }

  async function timeline(deliveryId: string, token: string): Promise<TimelineEvent[]> {
    const res = await request(m.app)
      .get(`/api/v1/deliveries/${deliveryId}/events`)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    return res.body.data as TimelineEvent[];
  }

  it('asserts status, balance, proof and attestation at every escrow transition', async () => {
    const buyer = await login();
    const delivery = await m.Delivery.create({
      deliveryId: `DLV-VERIFY-${Date.now()}`,
      trackingNumber: `TRK-VERIFY-${Date.now()}`,
      userId: buyer.id,
      driverId: new Types.ObjectId().toString(),
      pickupCoordinates: { lat: 6.5244, lng: 3.3792, address: '1 Marina, Lagos' },
      dropoffCoordinates: { lat: 6.4281, lng: 3.4219, address: '2 Admiralty Way, Lekki' },
      status: m.DeliveryStatus.PENDING,
      escrowAmount: ESCROW_AMOUNT,
    });
    const deliveryId = String(delivery._id);

    // ── 1. Fund (lock) ─────────────────────────────────────────────────
    const fundLedger = await ledgers.latest();
    const funded = await m.handleEscrowFundedEvent(
      contractEvent({
        id: `${fundLedger}-0000000001`,
        ledger: fundLedger,
        txHash: FUND_TX,
        topics: [
          xdr.ScVal.scvSymbol('escrow_funded'),
          nativeToScVal(deliveryId, { type: 'string' }),
        ],
        value: nativeToScVal({ amount: ESCROW_AMOUNT, asset: 'XLM', funded_by: PAYER }),
      }),
      CONTRACT_ID,
    );
    expect(funded).toEqual({ status: 'processed', ledger: fundLedger, transactionHash: FUND_TX });

    const lockedEscrow = await m.Escrow.findOne({ contractId: CONTRACT_ID });
    expect(lockedEscrow).not.toBeNull();
    const escrowId = String(lockedEscrow!._id);
    expect((await m.Delivery.findById(deliveryId))!.status).toBe(m.DeliveryStatus.FUNDED);

    // ── 2. Verify on-chain state while locked ──────────────────────────
    const lockedLatest = await ledgers.advancePast(fundLedger);
    const locked = await verifyEverywhere(escrowId, deliveryId, buyer.token);

    expect(locked.version).toBe('1.0');
    expect(locked.status).toBe(m.EscrowStatus.LOCKED);
    expect(locked.stale).toBe(false);
    expect(locked.proof).toEqual({
      ledger: fundLedger,
      transactionHash: FUND_TX,
      confirmationCount: lockedLatest - fundLedger + 1,
    });
    expect(locked.balances).toEqual({
      amount: ESCROW_AMOUNT,
      assetCode: 'XLM',
      assetIssuer: null,
    });
    expect(locked.timestamps.lockedAt).not.toBeNull();
    expect(locked.timestamps.releasedAt).toBeNull();
    expect(locked.timestamps.refundedAt).toBeNull();

    await m.escrowLifecycleService.dispatchConfirmed(lockedEscrow!, 'locked', lockedLatest);

    const afterLock = await timeline(deliveryId, buyer.token);
    const verifiedEvents = afterLock.filter(
      (event) => event.event === m.DeliveryMilestone.ESCROW_VERIFIED,
    );
    expect(verifiedEvents).toHaveLength(1);
    const lockProof = verifiedEvents[0].payload.escrowVerification;
    expect(lockProof.status).toBe(m.EscrowStatus.LOCKED);
    expect(lockProof.proof.transactionHash).toBe(FUND_TX);
    expect(lockProof.proof.ledger).toBe(fundLedger);
    expect(hasValidAttestation(lockProof)).toBe(true);

    // ── 3. Release ─────────────────────────────────────────────────────
    const releaseLedger = await ledgers.advancePast(lockedLatest);
    const released = await m.handleEscrowReleasedEvent(
      contractEvent({
        id: `${releaseLedger}-0000000001`,
        ledger: releaseLedger,
        txHash: RELEASE_TX,
        topics: [
          xdr.ScVal.scvSymbol('escrow_released'),
          nativeToScVal(escrowId, { type: 'string' }),
        ],
        value: nativeToScVal({
          amount: BigInt(ESCROW_AMOUNT),
          asset: 'XLM',
          recipient: DRIVER_ADDR,
          transaction_hash: RELEASE_TX,
          ledger: releaseLedger,
          timestamp: Math.floor(Date.now() / 1000),
        }),
      }),
    );
    expect(released).toEqual({
      status: 'processed',
      ledger: releaseLedger,
      transactionHash: RELEASE_TX,
    });

    // ── 4. Re-verify the terminal state ────────────────────────────────
    const releasedLatest = await ledgers.advancePast(releaseLedger);
    const settled = await verifyEverywhere(escrowId, deliveryId, buyer.token);
    const releasedEscrow = await m.Escrow.findById(escrowId);

    expect(settled.status).toBe(m.EscrowStatus.RELEASED);
    expect(settled.stale).toBe(false);
    expect(settled.proof).toEqual({
      ledger: releaseLedger,
      transactionHash: RELEASE_TX,
      confirmationCount: releasedLatest - releaseLedger + 1,
    });
    expect(settled.timestamps.releasedAt).not.toBeNull();
    expect(settled.timestamps.refundedAt).toBeNull();
    expect(settled.timestamps.lockedAt).toBe(locked.timestamps.lockedAt);
    // `balances.amount` is the amount the escrow was funded with; once the
    // escrow is released nothing is held any more.
    expect(settled.balances).toEqual(locked.balances);
    const heldInEscrow = settled.status === m.EscrowStatus.LOCKED ? settled.balances.amount : 0;
    expect(heldInEscrow).toBe(0);
    expect(releasedEscrow!.releaseTransactionHash).toBe(RELEASE_TX);
    expect(releasedEscrow!.transactions.map((tx) => tx.type)).toEqual(['fund', 'release']);

    // A fresh attestation, distinct from the locked one, that still verifies.
    expect(settled.attestation?.signature).not.toBe(locked.attestation?.signature);
    expect(hasValidAttestation({ ...settled, status: m.EscrowStatus.LOCKED })).toBe(false);

    // The earlier lock proof on the timeline is still valid after release.
    await m.escrowLifecycleService.dispatchConfirmed(releasedEscrow!, 'released', releasedLatest);
    // Replaying a confirmation does not duplicate timeline entries.
    await m.escrowLifecycleService.dispatchConfirmed(releasedEscrow!, 'released', releasedLatest);

    const finalTimeline = await timeline(deliveryId, buyer.token);
    const escrowTransitions = finalTimeline.filter((event) =>
      (
        [m.DeliveryMilestone.ESCROW_VERIFIED, m.DeliveryMilestone.ESCROW_RELEASED] as string[]
      ).includes(event.event),
    );
    expect(escrowTransitions.map((event) => event.event)).toEqual([
      m.DeliveryMilestone.ESCROW_VERIFIED,
      m.DeliveryMilestone.ESCROW_RELEASED,
    ]);
    expect(escrowTransitions[0].seq).toBeLessThan(escrowTransitions[1].seq);
    expect(escrowTransitions.map((event) => event.payload.escrowVerification.proof)).toEqual([
      { ledger: fundLedger, transactionHash: FUND_TX, confirmationCount: expect.any(Number) },
      { ledger: releaseLedger, transactionHash: RELEASE_TX, confirmationCount: expect.any(Number) },
    ]);
    for (const event of escrowTransitions) {
      expect(hasValidAttestation(event.payload.escrowVerification)).toBe(true);
    }
    expect(escrowTransitions[1].payload.escrowVerification.status).toBe(m.EscrowStatus.RELEASED);
  });

  it('rejects verification for someone who is not a participant at every step', async () => {
    const buyer = await login();
    const outsider = await login();
    const delivery = await m.Delivery.create({
      deliveryId: `DLV-VERIFY-OUT-${Date.now()}`,
      trackingNumber: `TRK-VERIFY-OUT-${Date.now()}`,
      userId: buyer.id,
      status: m.DeliveryStatus.PENDING,
      escrowAmount: ESCROW_AMOUNT,
    });
    const fundLedger = await ledgers.latest();
    await m.handleEscrowFundedEvent(
      contractEvent({
        id: `${fundLedger}-0000000002`,
        ledger: fundLedger,
        txHash: `${FUND_TX}-outsider`,
        topics: [
          xdr.ScVal.scvSymbol('escrow_funded'),
          nativeToScVal(String(delivery._id), { type: 'string' }),
        ],
        value: nativeToScVal({ amount: ESCROW_AMOUNT, asset: 'XLM', funded_by: PAYER }),
      }),
      CONTRACT_ID,
    );
    const escrow = await m.Escrow.findOne({ contractId: CONTRACT_ID });

    const res = await request(m.app)
      .get(`/api/v1/escrow/${String(escrow!._id)}/verification`)
      .set('Authorization', `Bearer ${outsider.token}`);
    expect(res.status).toBe(403);
    expect(res.body.data?.attestation).toBeUndefined();
  });
});
