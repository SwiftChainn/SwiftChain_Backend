import mongoose, { Document, Schema, Types } from 'mongoose';

/**
 * A public proof token for one escrow (#362).
 *
 * Issued from the escrow detail flow by a participant or an admin. The record
 * stores the signed verification payload taken at issue time, so the public
 * endpoint always serves the same immutable, attested response. The token
 * string itself is never stored: only its id, which the token's signature
 * binds to the escrow and expiry.
 */
export interface IEscrowProofToken extends Document {
  tokenId: string;
  escrow: Types.ObjectId;
  issuedBy: string;
  expiresAt: Date;
  revokedAt: Date | null;
  /** Signed `EscrowVerificationResponse` captured when the token was issued. */
  payload: Record<string, unknown>;
  createdAt: Date;
}

const EscrowProofTokenSchema = new Schema<IEscrowProofToken>(
  {
    tokenId: { type: String, required: true, unique: true },
    escrow: { type: Schema.Types.ObjectId, ref: 'Escrow', required: true, index: true },
    issuedBy: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    payload: { type: Schema.Types.Mixed, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false, minimize: false },
);

export default mongoose.model<IEscrowProofToken>('EscrowProofToken', EscrowProofTokenSchema);
