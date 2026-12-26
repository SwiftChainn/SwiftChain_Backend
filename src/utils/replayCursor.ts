import crypto from 'crypto';
import { Types } from 'mongoose';

/**
 * Opaque, tamper-evident cursors for socket reconnect replay.
 *
 * A cursor pins a client to a position in one delivery's `DeliveryEvent` log:
 * "I have seen every event up to and including `seq`". It travels as
 *
 *   base64url(JSON body) + '.' + base64url(HMAC-SHA256(body))
 *
 * The MAC key is derived from the server secret with a fixed label, so a
 * cursor signature can never be confused with a JWT or any other HMAC keyed
 * by the same secret. Clients must treat the string as opaque.
 */

/** Wire-format version, bumped whenever the body shape changes. */
const CURSOR_VERSION = 1;

/** Domain-separation label for the derived MAC key. */
const KEY_LABEL = 'swiftchain:socket-replay-cursor';

/**
 * Upper bound on accepted cursor length. Real cursors are ~150 chars; the cap
 * stops a client from making us HMAC arbitrarily large strings.
 */
const MAX_CURSOR_LENGTH = 512;

/** A position in a delivery's event log. */
export interface ReplayCursorPosition {
  deliveryId: string;
  /** Seq of the last event the holder has seen; 0 means "nothing yet". */
  seq: number;
  /** When the server issued the cursor (ms since epoch). */
  issuedAt: number;
}

export type ReplayCursorErrorCode = 'CURSOR_MALFORMED' | 'CURSOR_INVALID_SIGNATURE';

/** Raised when a cursor cannot be decoded or fails signature verification. */
export class ReplayCursorError extends Error {
  constructor(
    public readonly code: ReplayCursorErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ReplayCursorError';
  }
}

/** Compact on-the-wire body. Short keys keep cursors small. */
interface CursorBody {
  v: number;
  d: string;
  s: number;
  t: number;
}

function deriveKey(secret: string): Buffer {
  return crypto.createHmac('sha256', secret).update(KEY_LABEL).digest();
}

function sign(encodedBody: string, secret: string): string {
  return crypto.createHmac('sha256', deriveKey(secret)).update(encodedBody).digest('base64url');
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isCursorBody(value: unknown): value is CursorBody {
  if (typeof value !== 'object' || value === null) return false;
  const body = value as Record<string, unknown>;
  return (
    body.v === CURSOR_VERSION &&
    typeof body.d === 'string' &&
    Types.ObjectId.isValid(body.d) &&
    isNonNegativeInteger(body.s) &&
    isNonNegativeInteger(body.t) &&
    body.t > 0
  );
}

/**
 * Sign a cursor for the given log position.
 *
 * @throws {RangeError} If the position is not well-formed — this is always a
 *   programming error on the server side, never client input.
 */
export function encodeReplayCursor(position: ReplayCursorPosition, secret: string): string {
  const body: CursorBody = {
    v: CURSOR_VERSION,
    d: position.deliveryId,
    s: position.seq,
    t: position.issuedAt,
  };
  if (!isCursorBody(body)) {
    throw new RangeError(
      `Cannot encode replay cursor for delivery=${position.deliveryId} seq=${position.seq}`,
    );
  }

  const encodedBody = Buffer.from(JSON.stringify(body)).toString('base64url');
  return `${encodedBody}.${sign(encodedBody, secret)}`;
}

/**
 * Verify and decode a client-supplied cursor.
 *
 * The signature is checked before the body is parsed, so attacker-controlled
 * JSON never reaches `JSON.parse` unless we produced it ourselves.
 *
 * @throws {ReplayCursorError} `CURSOR_MALFORMED` for anything that is not
 *   shaped like a cursor, `CURSOR_INVALID_SIGNATURE` for a forged or
 *   tampered one.
 */
export function decodeReplayCursor(cursor: unknown, secret: string): ReplayCursorPosition {
  if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > MAX_CURSOR_LENGTH) {
    throw new ReplayCursorError('CURSOR_MALFORMED', 'Replay cursor is malformed');
  }

  const parts = cursor.split('.');
  if (parts.length !== 2 || parts[0].length === 0 || parts[1].length === 0) {
    throw new ReplayCursorError('CURSOR_MALFORMED', 'Replay cursor is malformed');
  }

  const [encodedBody, signature] = parts;
  const expected = Buffer.from(sign(encodedBody, secret));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw new ReplayCursorError('CURSOR_INVALID_SIGNATURE', 'Replay cursor signature is invalid');
  }

  let body: unknown;
  try {
    body = JSON.parse(Buffer.from(encodedBody, 'base64url').toString('utf-8'));
  } catch {
    throw new ReplayCursorError('CURSOR_MALFORMED', 'Replay cursor is malformed');
  }

  // Only reachable with a valid signature, i.e. a body we signed under an
  // older/incompatible format version.
  if (!isCursorBody(body)) {
    throw new ReplayCursorError('CURSOR_MALFORMED', 'Replay cursor is malformed');
  }

  return { deliveryId: body.d, seq: body.s, issuedAt: body.t };
}
