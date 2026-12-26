import mongoose, { Document, Schema } from 'mongoose';

export type InvocationStatus = 'succeeded' | 'failed';

export interface IInvocationLog extends Document {
  method: string;
  contractKey: string;
  txHash?: string;
  ledger?: number;
  status: InvocationStatus;
  latencyMs: number;
  callerContext?: string;
  errorMessage?: string;
  createdAt: Date;
  updatedAt: Date;
}

const InvocationLogSchema = new Schema<IInvocationLog>(
  {
    method: { type: String, required: true, trim: true },
    contractKey: { type: String, required: true, trim: true },
    txHash: { type: String, trim: true },
    ledger: { type: Number },
    status: { type: String, enum: ['succeeded', 'failed'], required: true },
    latencyMs: { type: Number, required: true, min: 0 },
    callerContext: { type: String, trim: true },
    errorMessage: { type: String, trim: true },
  },
  { timestamps: true },
);

InvocationLogSchema.index({ contractKey: 1, createdAt: -1 });
InvocationLogSchema.index({ txHash: 1 });

const InvocationLogModel = mongoose.model<IInvocationLog>('InvocationLog', InvocationLogSchema);

export default InvocationLogModel;
