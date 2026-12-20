import type { BillingInterval } from "./billing";

/* The port the billing application uses to reach Stripe (infrastructure/stripeGateway.ts). */

export type GatewaySubscription = {
  id: string;
  customer: string;
  status: string;
  metadata: Record<string, string>;
  priceId: string | null;
  interval: BillingInterval | null;
  /** Unix seconds; null when Stripe gives none. */
  currentPeriodEnd: number | null;
  cancelAtPeriodEnd: boolean;
  livemode: boolean;
};

export type GatewayEvent = {
  id: string;
  type: string;
  created: number;
  livemode: boolean;
  object: Record<string, unknown>;
};

/** Phase 5c: an invoice as the staff Usage and billing tab shows it (no customer details). */
export type GatewayInvoice = {
  id: string;
  number: string | null;
  status: string;
  totalCents: number;
  amountPaidCents: number;
  currency: string;
  /** Unix seconds. */
  created: number;
};

export type BillingGateway = {
  readonly livemode: boolean;
  /** The price Stripe holds under a lookup key, active or not. */
  findPrice(lookupKey: string): Promise<{ priceId: string; productId: string; amount: number; currency: string; active: boolean } | null>;
  createProduct(input: { name: string; planKey: string; version: number }, idempotencyKey: string): Promise<string>;
  createPrice(input: {
    productId: string; amount: number; currency: string; interval: BillingInterval; lookupKey: string; planKey: string; version: number;
  }, idempotencyKey: string): Promise<string>;
  createCustomer(input: { organizationId: string; name: string }, idempotencyKey: string): Promise<string>;
  createCheckout(input: {
    customerId: string; priceId: string; organizationId: string; planKey: string; version: number; successUrl: string; cancelUrl: string;
    idempotencyKey: string;
  }): Promise<{ url: string }>;
  /** Whether Stripe has a live subscription for the customer (made by any checkout, finished or not). */
  hasLiveSubscription(customerId: string): Promise<boolean>;
  createPortal(input: { customerId: string; returnUrl: string }): Promise<{ url: string }>;
  retrieveSubscription(id: string): Promise<GatewaySubscription | null>;
  /** When the oldest unpaid (open) invoice of a subscription was created, in Unix seconds, or null
      when none is open. The grace period after a failed payment counts from it (phase 3b). */
  oldestOpenInvoice(subscriptionId: string): Promise<number | null>;
  /** Phase 5c: the customer's latest invoices, newest first. */
  listInvoices(customerId: string, limit: number): Promise<GatewayInvoice[]>;
  /** Checks the signature and returns the event, or throws BillingError WEBHOOK_SIGNATURE_INVALID. */
  verifyEvent(rawBody: Buffer, signature: string | undefined): GatewayEvent;
};

