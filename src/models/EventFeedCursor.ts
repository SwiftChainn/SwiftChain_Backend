import mongoose, { Document, Schema } from 'mongoose';

export interface IEventFeedCursor extends Document {
  clientId: string;
  topic: string;
  lastLedgerSequence: number;
  lastEventId: string;
  updatedAt: Date;
}

const EventFeedCursorSchema = new Schema<IEventFeedCursor>(
  {
    clientId: { type: String, required: true, index: true },
    topic: { type: String, required: true, index: true },
    lastLedgerSequence: { type: Number, required: true, default: 0 },
    lastEventId: { type: String, required: true, default: '' },
  },
  { timestamps: true },
);

EventFeedCursorSchema.index({ clientId: 1, topic: 1 }, { unique: true });

export const EventFeedCursor =
  (mongoose.models.EventFeedCursor as mongoose.Model<IEventFeedCursor> | undefined) ??
  mongoose.model<IEventFeedCursor>('EventFeedCursor', EventFeedCursorSchema);

export default EventFeedCursor;
