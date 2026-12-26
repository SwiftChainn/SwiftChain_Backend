import crypto from 'crypto';
import { StatusCodes } from 'http-status-codes';
import EscrowProofToken from '../models/EscrowProofToken';
import {
  EscrowVerificationResponse,
  serializeEscrowVerificationResponse,
} from '../interfaces/escrowVerification';
import { escrowRepository, EscrowRepository } from '../repositories/EscrowRepository';
import {
  escrowVerificationService,
  EscrowVerificationService,
  EscrowVerificationRequester,
} from './escrowVerificationService';
import env from '../config/env';
import AppError from '../utils/AppError';
import logger from '../config/logger';

const TOKEN_VERSION = 1;
const SIGNATURE_DOMAIN = 'swiftchain:escrow-proof-token:v1';
const SIGNATURE_PATTERN = /^[a-f0-9]{64}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
/** Generous upper bound; real tokens are ~150 characters. */
const MAX_TOKEN_LENGTH = 512;

interface ProofTokenClaims {
  v: number;
  /** Token id (random UUID), the lookup key for revocation. */
  tid: string;
  /** Escrow MongoDB id the token is bound to. */
  eid: string;
  /** Expiry, unix seconds. */
  exp: number;
}

export interface IssuedEscrowProofToken {
  token: string;
  tokenId: string;
  url: string;
  expiresAt: Date;
}

/** Same message for every malformed or forged token so nothing is leaked. */
const invalidToken = (): AppError =>
  new AppError('Invalid escrow proof token.', StatusCodes.NOT_FOUND, true, 'ESCROW_PROOF_INVALID');

/**
 * Issues, revokes and resolves public escrow proof tokens (#362).
 *
 * A token is `<base64url claims>.<hex HMAC-SHA256>`, signed with the escrow
 * verification secret under its own domain prefix. Resolving checks the
 * signature and expiry first, then the stored record for revocation, and
 * finally re-checks the stored payload's attestation before returning it.
 */
export class EscrowProofTokenService {
  constructor(
    private readonly escrows: EscrowRepository = escrowRepository,
    private readonly verification: EscrowVerificationService = escrowVerificationService,
    private readonly signingSecret: string = env.ESCROW_VERIFICATION_SIGNING_SECRET,
    private readonly ttlSeconds: number = env.ESCROW_PROOF_TOKEN_TTL_SECONDS,
    private readonly now: () => Date = (): Date => new Date(),
  ) {}

  async issue(
    escrowIdentifier: string,
    requester: EscrowVerificationRequester,
  ): Promise<IssuedEscrowProofToken> {
    this.assertSecretConfigured();

    const escrow = await this.escrows.findByIdOrContractId(escrowIdentifier.trim());
    if (!escrow) throw new AppError('Escrow not found', StatusCodes.NOT_FOUND);

    // Access control, RPC freshness and signing all live in the verification
    // service; a token can only carry a payload the requester may see.
    const payload = await this.verification.getByEscrowId(String(escrow._id), requester);
    if (!payload.attestation) {
      throw new AppError(
        'Escrow proof cannot be shared while the verification is stale.',
        StatusCodes.CONFLICT,
        true,
        'ESCROW_PROOF_STALE',
      );
    }

    const tokenId = crypto.randomUUID();
    const expiresAt = new Date(this.now().getTime() + this.ttlSeconds * 1000);
    await EscrowProofToken.create({
      tokenId,
      escrow: escrow._id,
      issuedBy: requester.id,
      expiresAt,
      payload,
    });

    const token = this.sign({
      v: TOKEN_VERSION,
      tid: tokenId,
      eid: String(escrow._id),
      exp: Math.floor(expiresAt.getTime() / 1000),
    });
    const baseUrl = env.APP_BASE_URL.replace(/\/$/, '');
    return {
      token,
      tokenId,
      url: `${baseUrl}/api/v1/public/escrow-proofs/${token}`,
      expiresAt,
    };
  }

  /** Revoke a token. Only its issuer or an admin may do so; repeat calls are no-ops. */
  async revoke(
    escrowIdentifier: string,
    tokenId: string,
    requester: EscrowVerificationRequester,
  ): Promise<{ tokenId: string; revokedAt: Date }> {
    const escrow = await this.escrows.findByIdOrContractId(escrowIdentifier.trim());
    if (!escrow) throw new AppError('Escrow not found', StatusCodes.NOT_FOUND);

    const record = await EscrowProofToken.findOne({ tokenId, escrow: escrow._id });
    if (!record) throw new AppError('Escrow proof token not found.', StatusCodes.NOT_FOUND);
    if (requester.role !== 'admin' && record.issuedBy !== requester.id) {
      throw new AppError(
        'You are not allowed to revoke this escrow proof token.',
        StatusCodes.FORBIDDEN,
      );
    }

    if (!record.revokedAt) {
      record.revokedAt = this.now();
      await record.save();
    }
    return { tokenId: record.tokenId, revokedAt: record.revokedAt };
  }

  /** Resolve a public token to its signed payload. No authentication. */
  async resolve(token: string): Promise<EscrowVerificationResponse> {
    this.assertSecretConfigured();
    const claims = this.verify(token);

    if (this.now().getTime() >= claims.exp * 1000) {
      throw new AppError(
        'This escrow proof token has expired.',
        StatusCodes.GONE,
        true,
        'ESCROW_PROOF_EXPIRED',
      );
    }

    const record = await EscrowProofToken.findOne({ tokenId: claims.tid });
    if (!record || String(record.escrow) !== claims.eid) throw invalidToken();
    if (record.revokedAt) {
      throw new AppError(
        'This escrow proof token has been revoked.',
        StatusCodes.GONE,
        true,
        'ESCROW_PROOF_REVOKED',
      );
    }
    if (this.now().getTime() >= record.expiresAt.getTime()) {
      throw new AppError(
        'This escrow proof token has expired.',
        StatusCodes.GONE,
        true,
        'ESCROW_PROOF_EXPIRED',
      );
    }

    let payload: EscrowVerificationResponse | null;
    try {
      payload = serializeEscrowVerificationResponse(record.payload);
    } catch {
      payload = null;
    }
    if (!payload || !this.verification.hasValidAttestation(payload)) {
      logger.error(
        `[EscrowProofTokenService] Stored payload failed its attestation check tokenId=${claims.tid}`,
      );
      throw new AppError(
        'The escrow proof could not be verified.',
        StatusCodes.INTERNAL_SERVER_ERROR,
        true,
        'ESCROW_PROOF_INTEGRITY',
      );
    }
    return payload;
  }

  private sign(claims: ProofTokenClaims): string {
    const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${body}.${this.signature(body)}`;
  }

  private verify(token: string): ProofTokenClaims {
    if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) throw invalidToken();
    const parts = token.split('.');
    if (parts.length !== 2) throw invalidToken();
    const [body, signature] = parts;
    if (!BASE64URL_PATTERN.test(body) || !SIGNATURE_PATTERN.test(signature)) throw invalidToken();

    const expected = Buffer.from(this.signature(body), 'hex');
    const actual = Buffer.from(signature, 'hex');
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
      throw invalidToken();
    }

    let claims: ProofTokenClaims;
    try {
      claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf-8')) as ProofTokenClaims;
    } catch {
      throw invalidToken();
    }
    if (
      !claims ||
      claims.v !== TOKEN_VERSION ||
      typeof claims.tid !== 'string' ||
      typeof claims.eid !== 'string' ||
      !Number.isSafeInteger(claims.exp)
    ) {
      throw invalidToken();
    }
    return claims;
  }

  private signature(body: string): string {
    return crypto
      .createHmac('sha256', this.signingSecret)
      .update(`${SIGNATURE_DOMAIN}.${body}`)
      .digest('hex');
  }

  private assertSecretConfigured(): void {
    if (this.signingSecret.length < 32) {
      throw new AppError(
        'Escrow verification signing secret must contain at least 32 characters.',
        StatusCodes.SERVICE_UNAVAILABLE,
        true,
        'ESCROW_ATTESTATION_NOT_CONFIGURED',
      );
    }
  }
}

export const escrowProofTokenService = new EscrowProofTokenService();
