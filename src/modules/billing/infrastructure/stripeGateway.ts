import Stripe from "stripe";
import { BillingError, isLiveSubscription } from "../domain/billing";
import type { BillingGateway, GatewayEvent, GatewaySubscription } from "../domain/gateway";

export type { BillingGateway, GatewayEvent, GatewaySubscription };

/* The only code that talks to Stripe. The application uses this port, so tests use a fake and
   nothing is sent to Stripe while building or testing. Only Stripe ids, amounts and RFPilot ids
   (organization, plan) are sent: no member names, emails or proposal content. Checkout collects
   the billing email itself. */

export type StripeConfig = { secretKey: string; webhookSecret: string; livemode: boolean };

/** Reads the Stripe settings. Null when billing isn't set up (no key): the billing routes then
    answer BILLING_NOT_CONFIGURED. A live key is refused unless STRIPE_LIVE_MODE is "true" (D8),
    and a test key is refused when it is. */
export const stripeConfigFrom = (env: NodeJS.ProcessEnv): StripeConfig | null => {
  const secretKey = env.STRIPE_SECRET_KEY?.trim() ?? "";
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET?.trim() ?? "";
  if (!secretKey) return null;
  const livemode = env.STRIPE_LIVE_MODE === "true";
  const keyIsLive = secretKey.startsWith("sk_live_") || secretKey.startsWith("rk_live_");
  const keyIsTest = secretKey.startsWith("sk_test_") || secretKey.startsWith("rk_test_");
  if (livemode ? !keyIsLive : !keyIsTest) {
    throw new Error(livemode
      ? "STRIPE_LIVE_MODE is true but STRIPE_SECRET_KEY is not a live key."
      : "STRIPE_SECRET_KEY must be a test key (sk_test_ or rk_test_) unless STRIPE_LIVE_MODE is true.");
  }
  if (!webhookSecret.startsWith("whsec_")) throw new Error("STRIPE_WEBHOOK_SECRET must be set (whsec_...) when STRIPE_SECRET_KEY is.");
  return { secretKey, webhookSecret, livemode };
};

const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);
const idOf = (value: unknown): string | null =>
  text(value) ?? (value && typeof value === "object" ? text((value as { id?: unknown }).id) : null);

export const subscriptionFromStripe = (sub: Stripe.Subscription): GatewaySubscription => {
  const item = sub.items?.data?.[0];
  const interval: string | undefined = item?.price?.recurring?.interval;
  return {
    id: sub.id,
    customer: idOf(sub.customer) ?? "",
    status: sub.status,
    metadata: { ...(sub.metadata ?? {}) },
    priceId: idOf(item?.price),
    interval: interval === "month" || interval === "year" ? interval : null,
    currentPeriodEnd: typeof item?.current_period_end === "number" ? item.current_period_end : null,
    cancelAtPeriodEnd: sub.cancel_at_period_end === true,
    livemode: sub.livemode === true,
  };
};

export const createStripeGateway = (config: StripeConfig, client?: Stripe): BillingGateway => {
  const stripe = client ?? new Stripe(config.secretKey, { maxNetworkRetries: 2, timeout: 20_000, appInfo: { name: "RFPilot" } });
  return {
    livemode: config.livemode,
    async findPrice(lookupKey) {
      const found = await stripe.prices.list({ lookup_keys: [lookupKey], limit: 1 });
      const price = found.data[0];
      if (!price || typeof price.unit_amount !== "number") return null;
      return { priceId: price.id, productId: idOf(price.product) ?? "", amount: price.unit_amount, currency: price.currency, active: price.active };
    },
    async createProduct({ name, planKey, version }, idempotencyKey) {
      const product = await stripe.products.create(
        { name, metadata: { planKey, planVersion: String(version) } },
        { idempotencyKey },
      );
      return product.id;
    },
    async createPrice({ productId, amount, currency, interval, lookupKey, planKey, version }, idempotencyKey) {
      const price = await stripe.prices.create({
        product: productId,
        unit_amount: amount,
        currency,
        recurring: { interval },
        lookup_key: lookupKey,
        metadata: { planKey, planVersion: String(version) },
      }, { idempotencyKey });
      return price.id;
    },
    async createCustomer({ organizationId, name }, idempotencyKey) {
      const customer = await stripe.customers.create({ name, metadata: { organizationId } }, { idempotencyKey });
      return customer.id;
    },
    async hasLiveSubscription(customerId) {
      const found = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 20 });
      return found.data.some((subscription) => isLiveSubscription(subscription.status));
    },
    async createCheckout({ customerId, priceId, organizationId, planKey, version, successUrl, cancelUrl, idempotencyKey }) {
      const metadata = { organizationId, planKey, planVersion: String(version) };
      const session = await stripe.checkout.sessions.create({
        mode: "subscription",
        customer: customerId,
        client_reference_id: organizationId,
        line_items: [{ price: priceId, quantity: 1 }],
        metadata,
        subscription_data: { metadata },
        success_url: successUrl,
        cancel_url: cancelUrl,
        // Stripe's shortest: an abandoned page can't be paid hours later, after another checkout.
        expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
      }, { idempotencyKey });
      if (!session.url) throw new BillingError("BILLING_PROVIDER_ERROR", "Stripe didn't return a checkout page.", 502);
      return { url: session.url };
    },
    async createPortal({ customerId, returnUrl }) {
      const session = await stripe.billingPortal.sessions.create({ customer: customerId, return_url: returnUrl });
      return { url: session.url };
    },
    async retrieveSubscription(id) {
      try {
        return subscriptionFromStripe(await stripe.subscriptions.retrieve(id));
      } catch (error) {
        if ((error as { statusCode?: number })?.statusCode === 404) return null;
        throw error;
      }
    },
    async oldestOpenInvoice(subscriptionId) {
      const open = await stripe.invoices.list({ subscription: subscriptionId, status: "open", limit: 100 });
      const created = open.data.map((invoice) => invoice.created).filter((value) => typeof value === "number");
      return created.length > 0 ? Math.min(...created) : null;
    },
    async listInvoices(customerId, limit) {
      const page = await stripe.invoices.list({ customer: customerId, limit: Math.min(Math.max(limit, 1), 100) });
      return page.data.flatMap((invoice) => typeof invoice.id === "string" ? [{
        id: invoice.id,
        number: invoice.number ?? null,
        status: invoice.status ?? "unknown",
        totalCents: invoice.total ?? 0,
        amountPaidCents: invoice.amount_paid ?? 0,
        currency: invoice.currency,
        created: invoice.created,
      }] : []);
    },
    verifyEvent(rawBody, signature) {
      if (!signature) throw new BillingError("WEBHOOK_SIGNATURE_INVALID", "Missing Stripe signature.", 400);
      let event: Stripe.Event;
      try {
        event = stripe.webhooks.constructEvent(rawBody, signature, config.webhookSecret);
      } catch {
        throw new BillingError("WEBHOOK_SIGNATURE_INVALID", "The Stripe signature didn't match.", 400);
      }
      return {
        id: event.id,
        type: event.type,
        created: event.created,
        livemode: event.livemode,
        object: event.data.object as unknown as Record<string, unknown>,
      };
    },
  };
};
