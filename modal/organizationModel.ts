import type { Document} from "mongoose";
import mongoose, { Schema } from "mongoose";
import { ONBOARDING_STEPS, type OnboardingStep } from "../src/modules/organizationProfile/domain/organizationDetails";

export const ORGANIZATION_TYPES = ["corporate", "association", "agency", "venue", "government", "other"] as const;
export type OrganizationType = (typeof ORGANIZATION_TYPES)[number];

// legacy_holding keeps one pre-organization user's data apart until a DXG admin places them.
export const ORGANIZATION_KINDS = ["customer", "legacy_holding"] as const;
export type OrganizationKind = (typeof ORGANIZATION_KINDS)[number];

// The organization's plan: a plan key from the plan catalog (rfpilot.plans, managed by RFPilot
// staff). What each plan allows is in the catalog; an unknown key is held to the free trial
// (src/modules/entitlements/domain/plans.ts), so a stale value never unlocks anything.
export const PLAN_KEY_PATTERN = /^[a-z][a-z0-9_]{1,39}$/;
export type OrganizationPlan = string;

export const BILLING_STATUSES = ["none", "active", "past_due", "canceled"] as const;
export type BillingStatus = (typeof BILLING_STATUSES)[number];

export type OrganizationSubscription = {
  id: string;
  status: string;
  priceId: string | null;
  interval: "month" | "year" | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  /** Phase 3b: when the first failed payment was seen; the grace period counts from it. */
  pastDueSince?: Date | null;
  lastEventId: string | null;
  updatedAt: Date;
};

const DOMAIN_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const isIanaTimeZone = (value: string): boolean => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
};

export interface IOrganization extends Document {
  name: string;
  slug: string;
  status: "active" | "inactive";
  kind: OrganizationKind;
  type: OrganizationType | null;
  industry: string | null;
  country: string | null;
  timeZone: string | null;
  eventsPerYear: number | null;
  plan: OrganizationPlan;
  /** The plan version the organization is held on; absent means its plan's latest version. */
  planVersion?: number | null;
  billingStatus: BillingStatus;
  proposalsCreated: number;
  proposalPeriod?: { key: string; count: number } | null;
  limitSerial?: number;
  /** Subscriptions phase 3a: the Stripe customer RFPilot made for this organization. */
  stripeCustomerId?: string | null;
  /** Subscriptions phase 3a: the organization's Stripe subscription, as Stripe last reported it. */
  subscription?: OrganizationSubscription | null;
  verifiedDomains: string[];
  autoApproveDomain: boolean;
  requireTwoFactor: boolean;
  requireSso: boolean;
  allowManagerInvites: boolean;
  /** Where the Owner is in onboarding (details → plan → team → done). Older organizations are "done". */
  onboardingStep: OnboardingStep;
  /** Set only while RFPilot staff have blocked the organization (src/modules/organizationBlock).
      Absent on every organization that is not blocked; `status` is unrelated and not enforced. */
  blocked?: { at: Date; byStaffOrganizationId: string; byStaffAccountId: string } | null;
  createdAt: Date;
  updatedAt: Date;
}

const organizationSchema = new Schema<IOrganization>(
  {
    name: { type: String, required: true, trim: true },
    slug: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      match: [/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Invalid organization slug"],
    },
    status: {
      type: String,
      enum: ["active", "inactive"],
      default: "active",
      index: true,
    },
    kind: { type: String, enum: ORGANIZATION_KINDS, default: "customer", required: true },
    type: { type: String, enum: [...ORGANIZATION_TYPES, null], default: null },
    industry: { type: String, trim: true, maxlength: 120, default: null },
    country: { type: String, trim: true, uppercase: true, match: [/^[A-Z]{2}$/, "Invalid ISO country code"], default: null },
    timeZone: {
      type: String,
      trim: true,
      default: null,
      validate: { validator: (value: string | null) => value === null || isIanaTimeZone(value), message: "Invalid IANA time zone" },
    },
    eventsPerYear: { type: Number, min: 0, max: 100_000, default: null },
    plan: { type: String, match: PLAN_KEY_PATTERN, default: "free_trial", required: true },
    planVersion: { type: Number, min: 1, max: 1_000_000, validate: Number.isInteger, default: undefined },
    billingStatus: { type: String, enum: BILLING_STATUSES, default: "none", required: true },
    // Only ever incremented with proposal creation; deleting a proposal never frees a slot.
    proposalsCreated: { type: Number, min: 0, default: 0, required: true },
    // Subscriptions phase 2c: bumped by each seat or team check, so two transactions adding to the
    // same organization conflict instead of both taking the last seat. No meaning beyond that.
    limitSerial: { type: Number, min: 0, default: 0 },
    // Subscriptions phase 2c: the count for a monthly allowance, for the month (UTC) it counts.
    proposalPeriod: {
      type: new mongoose.Schema({ key: { type: String, match: /^\d{4}-\d{2}$/ }, count: { type: Number, min: 0 } }, { _id: false }),
      default: undefined,
    },
    // Subscriptions phase 3a (src/modules/billing). Set only from Stripe: the customer when the
    // Owner first checks out, the subscription from the webhook. Holds Stripe ids and dates only.
    stripeCustomerId: { type: String, match: /^cus_[A-Za-z0-9]{1,250}$/, default: undefined },
    subscription: {
      type: new mongoose.Schema({
        id: { type: String, match: /^sub_[A-Za-z0-9]{1,250}$/, required: true },
        status: { type: String, match: /^[a-z_]{3,40}$/, required: true },
        priceId: { type: String, match: /^price_[A-Za-z0-9]{1,250}$/, default: null },
        interval: { type: String, enum: ["month", "year", null], default: null },
        currentPeriodEnd: { type: Date, default: null },
        cancelAtPeriodEnd: { type: Boolean, default: false },
        pastDueSince: { type: Date, default: null },
        lastEventId: { type: String, match: /^evt_[A-Za-z0-9]{1,250}$/, default: null },
        updatedAt: { type: Date, required: true },
      }, { _id: false }),
      default: undefined,
    },
    verifiedDomains: {
      type: [{ type: String, trim: true, lowercase: true, match: [DOMAIN_PATTERN, "Invalid domain"] }],
      default: [],
    },
    autoApproveDomain: { type: Boolean, default: false },
    requireTwoFactor: { type: Boolean, default: false },
    // Members whose email is on the SSO connection's domains must use it (the Owner is exempt).
    requireSso: { type: Boolean, default: false },
    allowManagerInvites: { type: Boolean, default: false },
    onboardingStep: { type: String, enum: ONBOARDING_STEPS, default: "done", required: true },
    // The organization block marker. NO default: a document without it is not blocked. Written
    // and removed only by the staff block service (staffAccess/infrastructure/mongoOrganizationBlockStore.ts).
    blocked: {
      type: new Schema(
        { at: { type: Date, required: true }, byStaffOrganizationId: { type: String, required: true }, byStaffAccountId: { type: String, required: true } },
        { _id: false },
      ),
    },
  },
  { timestamps: true },
);

organizationSchema.path("verifiedDomains").validate(
  (domains: string[]) => new Set(domains).size === domains.length,
  "Verified domains must be unique",
);
organizationSchema.index({ verifiedDomains: 1 });
// One organization per Stripe customer (subscriptions phase 3a).
organizationSchema.index({ stripeCustomerId: 1 }, { unique: true, partialFilterExpression: { stripeCustomerId: { $type: "string" } } });
// The hourly grace check reads only organizations whose payment failed (phase 3b).
organizationSchema.index({ "subscription.pastDueSince": 1 }, { partialFilterExpression: { "subscription.pastDueSince": { $type: "date" } } });

const Organization = mongoose.model<IOrganization>("Organization", organizationSchema);
export default Organization;
