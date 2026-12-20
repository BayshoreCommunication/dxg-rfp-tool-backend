import type { Document} from "mongoose";
import mongoose, { Schema } from "mongoose";

export type NotificationType =
  | "proposal_view"
  | "proposal_expiring_soon"
  | "proposal_expired"
  | "vendor_response"
  | "support_ticket"
  | "access_request";

export interface INotification extends Document {
  organizationId?: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  proposalId?: mongoose.Types.ObjectId | null;
  type: NotificationType;
  title: string;
  message: string;
  isRead: boolean;
  readAt?: Date | null;
  metadata?: Record<string, unknown>;
  dedupeKey?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const notificationSchema = new Schema<INotification>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", index: true },
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    proposalId: {
      type: Schema.Types.ObjectId,
      ref: "Proposal",
      default: null,
    },
    type: {
      type: String,
      enum: [
        "proposal_view",
        "proposal_expiring_soon",
        "proposal_expired",
        "vendor_response",
        "support_ticket",
        "access_request",
      ],
      required: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
    },
    message: {
      type: String,
      required: true,
      trim: true,
    },
    isRead: {
      type: Boolean,
      default: false,
      index: true,
    },
    readAt: {
      type: Date,
      default: null,
    },
    metadata: {
      type: Schema.Types.Mixed,
      default: {},
    },
    dedupeKey: {
      type: String,
      default: null,
    },
  },
  {
    timestamps: true,
  },
);

notificationSchema.index({ userId: 1, createdAt: -1 });
notificationSchema.index({ organizationId: 1, userId: 1, createdAt: -1 });
notificationSchema.index(
  { dedupeKey: 1 },
  {
    unique: true,
    partialFilterExpression: { dedupeKey: { $type: "string" } },
  },
);

const Notification = mongoose.model<INotification>(
  "Notification",
  notificationSchema,
);

export default Notification;
