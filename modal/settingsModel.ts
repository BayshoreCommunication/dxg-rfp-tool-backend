import type { Document} from "mongoose";
import mongoose, { Schema } from "mongoose";

export interface ISettings extends Document {
  organizationId?: mongoose.Types.ObjectId;
  userId?: mongoose.Types.ObjectId;
  branding: {
    brandName: string;
    linkPrefix: string;
    defaultFont: string;
    signatureColor: string;
    logoFile: string | null;
  };
  proposals: {
    proposalLanguage: string;
    defaultCurrency: string;
    expiryDate: string;
    priceSeparator: string;
    dateFormat: string;
    decimalPrecision: string;
    contacts: {
      email: { enabled: boolean; value: string };
      call: { enabled: boolean; value: string };
    };
    downloadPreview: string;
    teammateEmail: string;
  };
  signatures: {
    signatureType: string;      // "Upload" | "Draw"
    signatureImageUrl: string;  // used when type = "Upload"
    signatureText: string;      // used when type = "Draw"
    signatureStyle: string;     // used when type = "Draw" (font family)
  };
  notifications: {
    mutedUntil: Date | null;
    proposalViews: NotificationDeliveryPreference;
    proposalDeadlines: NotificationDeliveryPreference;
    vendorResponses: NotificationDeliveryPreference;
    productUpdates: NotificationDeliveryPreference;
    securityAlerts: NotificationDeliveryPreference;
  };
  createdAt: Date;
  updatedAt: Date;
}

type NotificationDeliveryPreference = {
  inApp: boolean;
  email: boolean;
  frequency: "immediate" | "daily" | "weekly";
};

// The /notification/settings page saves these. Before this sub-schema existed Mongoose's strict
// mode dropped them silently, so the save answered 200 and the page fell back to the defaults.
// Defaults mirror DEFAULT_NOTIFICATION_PREFERENCES in the dashboard (lib/notifications/preferences.ts).
const deliveryPreference = (inApp: boolean, email: boolean, frequency: string) =>
  new Schema(
    {
      inApp: { type: Boolean, default: inApp },
      email: { type: Boolean, default: email },
      frequency: { type: String, enum: ["immediate", "daily", "weekly"], default: frequency },
    },
    { _id: false },
  );

const settingsSchema = new Schema<ISettings>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", index: true },
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
    },
    branding: {
      brandName: { type: String, default: "", trim: true },
      linkPrefix: { type: String, default: "", trim: true },
      defaultFont: { type: String, default: "Poppins", trim: true },
      signatureColor: { type: String, default: "#2DC6F5", trim: true },
      logoFile: { type: String, default: null },
    },
    proposals: {
      proposalLanguage: { type: String, default: "English", trim: true },
      defaultCurrency: { type: String, default: "$", trim: true },
      expiryDate: { type: String, default: "None", trim: true },
      priceSeparator: { type: String, default: "NONE", trim: true },
      dateFormat: { type: String, default: "MM/DD/YYYY", trim: true },
      decimalPrecision: { type: String, default: "2", trim: true },
      contacts: {
        email: {
          enabled: { type: Boolean, default: true },
          value: { type: String, default: "", trim: true },
        },
        call: {
          enabled: { type: Boolean, default: false },
          value: { type: String, default: "", trim: true },
        },
      },
      downloadPreview: { type: String, default: "Yes", trim: true },
      teammateEmail: { type: String, default: "", trim: true },
    },
    signatures: {
      signatureType: { type: String, default: "Upload", trim: true },
      signatureImageUrl: { type: String, default: "", trim: true },
      signatureText: { type: String, default: "", trim: true },
      signatureStyle: { type: String, default: "", trim: true },
    },
    notifications: {
      mutedUntil: { type: Date, default: null },
      proposalViews: { type: deliveryPreference(true, false, "immediate"), default: () => ({}) },
      proposalDeadlines: { type: deliveryPreference(true, true, "immediate"), default: () => ({}) },
      vendorResponses: { type: deliveryPreference(true, true, "immediate"), default: () => ({}) },
      productUpdates: { type: deliveryPreference(true, false, "weekly"), default: () => ({}) },
      securityAlerts: { type: deliveryPreference(false, true, "immediate"), default: () => ({}) },
    },
  },
  { timestamps: true }
);

settingsSchema.index({ userId: 1 });
settingsSchema.index({ organizationId: 1, userId: 1 });

const Settings = mongoose.model<ISettings>("Settings", settingsSchema);

export default Settings;
