/* Subscriptions phase 3a: Stripe billing. Pure rules, no Stripe or database code. */

export type BillingInterval = "month" | "year";
export const BILLING_INTERVALS: readonly BillingInterval[] = ["month", "year"];
export const isBillingInterval = (value: unknown): value is BillingInterval =>
  value === "month" || value === "year";

/** The organization's billing status as every plan check and screen reads it. */
export type BillingStatus = "none" | "active" | "past_due" | "canceled";

/** Stripe subscription statuses (anything else Stripe adds is treated as not paying). */
export type StripeSubscriptionStatus =
  | "active" | "trialing" | "past_due" | "unpaid" | "canceled" | "incomplete" | "incomplete_expired" | "paused";

/** A subscription in one of these is the organization's plan: staff can't change the plan, and
    the Owner manages it in the Stripe portal instead of starting a second checkout. */
export const LIVE_SUBSCRIPTION_STATUSES: readonly string[] = ["active", "trialing", "past_due", "unpaid", "incomplete", "paused"];
export const isLiveSubscription = (status: unknown) => typeof status === "string" && LIVE_SUBSCRIPTION_STATUSES.includes(status);

/** What a subscription in each status does to the organization's plan:
    - `subscribed`: the plan and version of the subscription's price apply.
    - `ended`: the plan falls back to the free trial (no data is removed).
    - `pending`: nothing changes yet (the first payment isn't done, or the subscription is paused).
    `past_due` keeps the plan here; the grace period that ends it comes in phase 3b (D7). */
export type SubscriptionEffect = "subscribed" | "ended" | "pending";
export const effectOf = (status: string): SubscriptionEffect => {
  if (status === "active" || status === "trialing" || status === "past_due" || status === "unpaid") return "subscribed";
  if (status === "canceled" || status === "incomplete_expired") return "ended";
  return "pending";
};

export const billingStatusOf = (status: string): BillingStatus => {
  if (status === "active" || status === "trialing") return "active";
  if (status === "past_due" || status === "unpaid") return "past_due";
  if (status === "canceled" || status === "incomplete_expired") return "canceled";
  return "none";
};

/** The Stripe lookup key of a plan version's price: one per plan, version, interval and mode, so a
    retried "Create Stripe prices" finds what it made before instead of making a second price. */
export const priceLookupKey = (planKey: string, version: number, interval: BillingInterval, livemode: boolean) =>
  `rfpilot_${planKey}_v${version}_${interval}${livemode ? "" : "_test"}`;

/** Stripe events the webhook applies. Every other type is answered 200 and ignored. */
export const HANDLED_EVENTS = [
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "invoice.payment_failed",
] as const;
export type HandledEvent = (typeof HANDLED_EVENTS)[number];
export const isHandledEvent = (type: unknown): type is HandledEvent =>
  typeof type === "string" && (HANDLED_EVENTS as readonly string[]).includes(type);

export const STRIPE_ID = {
  customer: /^cus_[A-Za-z0-9]{1,250}$/,
  subscription: /^sub_[A-Za-z0-9]{1,250}$/,
  price: /^price_[A-Za-z0-9]{1,250}$/,
  product: /^prod_[A-Za-z0-9]{1,250}$/,
  event: /^evt_[A-Za-z0-9]{1,250}$/,
  object: /^[a-z]{2,6}_[A-Za-z0-9]{1,250}$/,
};

export class BillingError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 400) {
    super(message);
  }
}
