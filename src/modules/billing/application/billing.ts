import { FALLBACK_PLAN, type PlanCatalog } from "../../entitlements/domain/planCatalog";
import { parseReason } from "../../entitlements/domain/planCatalogEdits";
import { isPlanStaff, type PlanStaff } from "../../entitlements/application/manageOrganizationPlans";
import { hasOrganizationAction } from "../../identity/domain/authorizationPolicy";
import {
  BILLING_INTERVALS,
  BillingError,
  billingStatusOf,
  effectOf,
  isBillingInterval,
  isHandledEvent,
  isLiveSubscription,
  priceLookupKey,
  STRIPE_ID,
  type BillingInterval,
  type BillingStatus,
} from "../domain/billing";
import type { BillingGateway, GatewayEvent, GatewaySubscription } from "../domain/gateway";

/* Subscriptions phase 3a. Stripe owns the subscription of an organization that has one; this
   service starts a checkout or the Stripe portal for the Owner, creates the Stripe prices of a
   plan version for staff, and applies what Stripe reports back through the webhook. */

export type BillingOrganization = {
  id: string;
  name: string;
  kind: string;
  plan: string | null;
  stripeCustomerId: string | null;
  subscription: { id: string; status: string } | null;
};

export type SubscriptionUpdate = {
  /** The plan and version to set, or null to leave the plan as it is (a pending subscription). */
  plan: { key: string; version: number } | null;
  billingStatus: BillingStatus;
  subscription: {
    id: string; status: string; priceId: string | null; interval: BillingInterval | null;
    currentPeriodEnd: Date | null; cancelAtPeriodEnd: boolean;
  };
  eventId: string;
};

export interface BillingOrganizations {
  find(organizationId: string): Promise<BillingOrganization | null>;
  /** Stores the Stripe customer if the organization has none yet; returns the one it has. */
  setCustomer(organizationId: string, customerId: string): Promise<string | null>;
  /** Applies the update if the organization's stored customer is `customerId`. Records a plan
      change in the organization's security audit when the plan changes. Null when nothing matched. */
  applySubscription(organizationId: string, customerId: string, update: SubscriptionUpdate):
    Promise<{ fromPlan: string | null; toPlan: string | null } | null>;
}

export type VersionPrices = {
  name: string;
  status: "draft" | "published";
  currency: string;
  amounts: Partial<Record<BillingInterval, number>>;
};

export interface BillingPrices {
  /** The recorded Stripe price of a plan version's interval, in this mode. */
  priceFor(planKey: string, version: number, interval: BillingInterval, livemode: boolean): Promise<string | null>;
  /** Which plan version a Stripe price is, in this mode. */
  versionOfPrice(priceId: string, livemode: boolean): Promise<{ planKey: string; version: number } | null>;
  pricedVersion(planKey: string, version: number): Promise<VersionPrices | null>;
  record(input: {
    planKey: string; version: number; interval: BillingInterval; productId: string; priceId: string;
    amount: number; currency: string; livemode: boolean; actor: string; reason: string;
  }): Promise<void>;
}

export interface BillingEvents {
  /** Records an event for the organization. "done" when it was already applied or ignored. */
  receive(organizationId: string, event: GatewayEvent, objectId: string | null): Promise<"new" | "done">;
  finish(organizationId: string, eventId: string, outcome: "applied" | "ignored", detail: string | null): Promise<void>;
  /** Runs `work` while no other webhook for the same subscription runs (a database lock held for
      the duration), so two deliveries can't write the subscription in the wrong order. */
  serialize<T>(organizationId: string, subscriptionId: string, work: () => Promise<T>): Promise<T>;
}

export type BillingDependencies = {
  /** Null when Stripe isn't set up: every billing call answers BILLING_NOT_CONFIGURED. */
  gateway: () => BillingGateway | null;
  organizations: BillingOrganizations;
  prices: BillingPrices;
  events: BillingEvents;
  catalog: () => Promise<PlanCatalog>;
  frontendUrl: string;
  log?: (message: string, detail: Record<string, unknown>) => void;
};

export type BillingMember = { organizationId: string; userId: string; roles: readonly string[] };

export type WebhookResult = { outcome: "applied" | "ignored" | "duplicate"; detail?: string };

const MONGO_ID = /^[a-f0-9]{24}$/;
const LEGACY_HOLDING = "legacy_holding";

const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);
const idOf = (value: unknown): string | null =>
  text(value) ?? (value && typeof value === "object" ? text((value as { id?: unknown }).id) : null);

/** The subscription an event is about. Invoices name it under parent.subscription_details. */
export const subscriptionIdOf = (event: GatewayEvent): string | null => {
  const object = event.object;
  let id: string | null = null;
  if (event.type === "checkout.session.completed") {
    id = object.mode === "subscription" ? idOf(object.subscription) : null;
  } else if (event.type.startsWith("customer.subscription.")) {
    id = text(object.id);
  } else if (event.type.startsWith("invoice.")) {
    const parent = object.parent as { subscription_details?: { subscription?: unknown } } | null | undefined;
    id = idOf(parent?.subscription_details?.subscription) ?? idOf(object.subscription);
  }
  return id && STRIPE_ID.subscription.test(id) ? id : null;
};

export const createBilling = (dependencies: BillingDependencies) => {
  const { organizations, prices, events, catalog } = dependencies;
  const log = dependencies.log ?? ((message, detail) => console.warn(message, detail));
  const returnUrl = `${dependencies.frontendUrl.replace(/\/+$/, "")}/settings/billing`;

  const gatewayOrFail = (): BillingGateway => {
    const gateway = dependencies.gateway();
    if (!gateway) throw new BillingError("BILLING_NOT_CONFIGURED", "Billing isn't set up yet.", 503);
    return gateway;
  };

  const ownerOrganization = async (member: BillingMember) => {
    if (!hasOrganizationAction(member.roles, "billing:manage")) {
      throw new BillingError("OWNER_ONLY", "Only the organization's Owner can manage billing.", 403);
    }
    const organization = MONGO_ID.test(member.organizationId) ? await organizations.find(member.organizationId) : null;
    if (!organization) throw new BillingError("ORGANIZATION_NOT_FOUND", "The organization was not found.", 404);
    if (organization.kind === LEGACY_HOLDING) {
      throw new BillingError("BILLING_NOT_AVAILABLE", "Billing isn't available for this account yet.", 403);
    }
    return organization;
  };

  return {
    /** The Owner starts a subscription: returns the Stripe Checkout page to send them to. */
    async checkout(member: BillingMember, input: { planKey?: unknown; interval?: unknown }) {
      const gateway = gatewayOrFail();
      const organization = await ownerOrganization(member);
      if (isLiveSubscription(organization.subscription?.status)) {
        throw new BillingError("ALREADY_SUBSCRIBED", "This organization already has a subscription. Change it from Manage billing.", 409);
      }
      if (!isBillingInterval(input.interval)) throw new BillingError("INVALID_BILLING_INTERVAL", "Choose monthly or yearly billing.", 400);
      const planKey = text(input.planKey);
      const plan = planKey ? (await catalog()).plans.get(planKey) : undefined;
      if (!plan || plan.visibility !== "public" || plan.retired || plan.key === FALLBACK_PLAN) {
        throw new BillingError("PLAN_NOT_AVAILABLE", "That plan can't be chosen.", 400);
      }
      const priceId = await prices.priceFor(plan.key, plan.version, input.interval, gateway.livemode);
      if (!priceId) throw new BillingError("PRICE_NOT_AVAILABLE", "That plan can't be bought online yet.", 409);
      // Our record is filled in by the webhook after payment, so a checkout finished moments ago
      // (or in another tab) may not be in it yet: ask Stripe too.
      if (organization.stripeCustomerId && await gateway.hasLiveSubscription(organization.stripeCustomerId)) {
        throw new BillingError("ALREADY_SUBSCRIBED", "This organization already has a subscription. Change it from Manage billing.", 409);
      }
      let customerId = organization.stripeCustomerId;
      if (!customerId) {
        const created = await gateway.createCustomer(
          { organizationId: organization.id, name: organization.name },
          `rfpilot-customer-${organization.id}-${gateway.livemode ? "live" : "test"}`,
        );
        customerId = await organizations.setCustomer(organization.id, created);
        if (!customerId) throw new BillingError("ORGANIZATION_NOT_FOUND", "The organization was not found.", 404);
      }
      return gateway.createCheckout({
        customerId,
        priceId,
        organizationId: organization.id,
        planKey: plan.key,
        version: plan.version,
        successUrl: `${returnUrl}?checkout=success`,
        cancelUrl: `${returnUrl}?checkout=canceled`,
        // A double click within the same minute gets the same checkout page, not a second one.
        idempotencyKey: `rfpilot-checkout-${organization.id}-${plan.key}-v${plan.version}-${input.interval}-${Math.floor(Date.now() / 60_000)}`,
      });
    },

    /** The Owner manages an existing subscription (plan, card, invoices, cancel) in Stripe. */
    async portal(member: BillingMember) {
      const gateway = gatewayOrFail();
      const organization = await ownerOrganization(member);
      if (!organization.stripeCustomerId) {
        throw new BillingError("NO_BILLING_ACCOUNT", "This organization hasn't subscribed yet.", 409);
      }
      return gateway.createPortal({ customerId: organization.stripeCustomerId, returnUrl });
    },

    /** Staff create the Stripe prices of a published version (one per priced interval). Safe to
        run again: a price already made is found by its lookup key and recorded once. */
    async createStripePrices(staff: PlanStaff, planKey: string, versionInput: unknown, input: { reason?: unknown }) {
      if (!isPlanStaff(staff)) throw new BillingError("FORBIDDEN", "Only RFPilot staff can do this.", 403);
      const gateway = gatewayOrFail();
      const reason = (() => {
        try { return parseReason(input.reason); } catch { throw new BillingError("INVALID_CATALOG_EDIT", "Give a reason for this change (3–500 characters).", 400); }
      })();
      const version = Number(versionInput);
      if (!Number.isInteger(version) || version < 1) throw new BillingError("PLAN_NOT_FOUND", "The plan version was not found.", 404);
      const priced = await prices.pricedVersion(planKey, version);
      if (!priced) throw new BillingError("PLAN_NOT_FOUND", "The plan version was not found.", 404);
      if (priced.status !== "published") throw new BillingError("VERSION_NOT_PUBLISHED", "Publish the version before creating its Stripe prices.", 409);
      const intervals = BILLING_INTERVALS.filter((interval) => typeof priced.amounts[interval] === "number" && priced.amounts[interval]! > 0);
      if (intervals.length === 0) throw new BillingError("VERSION_NOT_PRICED", "This version has no monthly or yearly price.", 409);
      const mode = gateway.livemode ? "live" : "test";
      let productId: string | null = null;
      const created: Array<{ interval: BillingInterval; priceId: string }> = [];
      for (const interval of intervals) {
        const amount = priced.amounts[interval]!;
        const lookupKey = priceLookupKey(planKey, version, interval, gateway.livemode);
        let priceId = await prices.priceFor(planKey, version, interval, gateway.livemode);
        if (!priceId) {
          const found = await gateway.findPrice(lookupKey);
          if (found && !found.active) {
            throw new BillingError("STRIPE_PRICE_INACTIVE", "Stripe has an archived price under this version's key. Restore or remove it in Stripe.", 409);
          }
          if (found && (found.amount !== amount || found.currency !== priced.currency)) {
            throw new BillingError("STRIPE_PRICE_MISMATCH", "Stripe has a different price under this version's key. Check it in Stripe.", 409);
          }
          let product: string | null = found?.productId ?? productId;
          if (!product) {
            product = await gateway.createProduct(
              { name: `${priced.name} (version ${version})`, planKey, version },
              `rfpilot-product-${planKey}-v${version}-${mode}`,
            );
          }
          productId = product;
          priceId = found?.priceId ?? await gateway.createPrice(
            { productId: product, amount, currency: priced.currency, interval, lookupKey, planKey, version },
            `rfpilot-price-${lookupKey}`,
          );
          await prices.record({
            planKey, version, interval, productId: product, priceId, amount, currency: priced.currency,
            livemode: gateway.livemode, actor: staff.adminId, reason,
          });
        }
        created.push({ interval, priceId });
      }
      return { planKey, version, livemode: gateway.livemode, prices: created };
    },

    /** Applies one Stripe webhook. Answers only after the change is stored, so a failure makes
        Stripe send it again. What happens is decided from the subscription as Stripe has it now,
        never from the event body, so events that arrive late or out of order change nothing. */
    async webhook(rawBody: Buffer, signature: string | undefined): Promise<WebhookResult> {
      const gateway = gatewayOrFail();
      const event = gateway.verifyEvent(rawBody, signature);
      if (event.livemode !== gateway.livemode) return { outcome: "ignored", detail: "other_mode" };
      if (!isHandledEvent(event.type) || !STRIPE_ID.event.test(event.id)) return { outcome: "ignored", detail: "not_handled" };
      const subscriptionId = subscriptionIdOf(event);
      if (!subscriptionId) return { outcome: "ignored", detail: "no_subscription" };
      const subscription = await gateway.retrieveSubscription(subscriptionId);
      if (!subscription) return { outcome: "ignored", detail: "subscription_not_found" };
      const organizationId = subscription.metadata.organizationId;
      const organization = organizationId && MONGO_ID.test(organizationId) ? await organizations.find(organizationId) : null;
      // The customer is the one this organization's checkout made: an event for any other
      // customer never touches it, whatever its metadata says.
      if (!organization || !organization.stripeCustomerId || organization.stripeCustomerId !== subscription.customer) {
        log("billing.webhook.unmatched", { eventId: event.id, type: event.type });
        return { outcome: "ignored", detail: "organization_not_matched" };
      }
      const objectId = idOf(event.object.id);
      // One subscription's webhooks run one at a time, and each reads the subscription again once
      // it holds the lock: the last write is always Stripe's latest state.
      const run = () => events.serialize(organization.id, subscription.id, async (): Promise<WebhookResult> => {
        const state = await events.receive(organization.id, event, objectId && STRIPE_ID.object.test(objectId) ? objectId : null);
        if (state === "done") return { outcome: "duplicate" };
        const ignore = async (detail: string): Promise<WebhookResult> => {
          await events.finish(organization.id, event.id, "ignored", detail);
          return { outcome: "ignored", detail };
        };
        const latest = await gateway.retrieveSubscription(subscription.id);
        const stored = await organizations.find(organization.id);
        if (!latest || !stored || latest.customer !== stored.stripeCustomerId) return ignore("organization_not_matched");
        // An organization holds one live subscription. Events about an earlier, ended one (or a
        // second one made outside RFPilot) don't change the plan of the current one.
        const current = stored.subscription;
        if (current && current.id !== latest.id && isLiveSubscription(current.status)) {
          log("billing.webhook.other_subscription", { eventId: event.id, organizationId: organization.id });
          return ignore("other_subscription");
        }
        // Stripe never brings an ended subscription back; a state saying so is stale.
        if (current && current.id === latest.id && effectOf(current.status) === "ended" && effectOf(latest.status) !== "ended") {
          return ignore("subscription_ended");
        }
        const update = await updateFor(latest, event.id);
        if (typeof update === "string") return ignore(update);
        const applied = await organizations.applySubscription(organization.id, latest.customer, update);
        if (!applied) return ignore("organization_not_matched");
        await events.finish(organization.id, event.id, "applied", null);
        return { outcome: "applied" };
      });
      try {
        return await run();
      } catch (error) {
        if (error instanceof BillingError && error.code === "ORGANIZATION_NOT_READY") {
          log("billing.webhook.organization_not_ready", { eventId: event.id, organizationId: organization.id });
          return { outcome: "ignored", detail: "organization_not_ready" };
        }
        throw error;
      }
    },
  };

  async function updateFor(subscription: GatewaySubscription, eventId: string): Promise<SubscriptionUpdate | string> {
    const effect = effectOf(subscription.status);
    let plan: SubscriptionUpdate["plan"] = null;
    if (effect === "subscribed") {
      if (!subscription.priceId) return "no_price";
      const version = await prices.versionOfPrice(subscription.priceId, subscription.livemode);
      if (!version) return "unknown_price";
      plan = { key: version.planKey, version: version.version };
    } else if (effect === "ended") {
      const fallback = (await catalog()).plans.get(FALLBACK_PLAN);
      plan = { key: FALLBACK_PLAN, version: fallback?.version ?? 1 };
    }
    return {
      plan,
      billingStatus: billingStatusOf(subscription.status),
      subscription: {
        id: subscription.id,
        status: subscription.status,
        priceId: subscription.priceId,
        interval: subscription.interval,
        currentPeriodEnd: subscription.currentPeriodEnd ? new Date(subscription.currentPeriodEnd * 1000) : null,
        cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
      },
      eventId,
    };
  }
};

export type Billing = ReturnType<typeof createBilling>;
