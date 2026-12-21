import { planCatalog } from "../entitlements/infrastructure/postgresPlanCatalog";
import { createBilling } from "./application/billing";
import { createBillingSummary } from "./application/billingSummary";
import { createBillingOverview } from "./application/billingOverview";
import { createOrganizationBilling } from "./application/organizationBilling";
import { mongoBillingCustomers } from "./infrastructure/mongoBillingCustomers";
import { organizationCost, organizationUsage } from "../usageMetering/application";
import { mongoSecurityAuditWriter } from "../auth/infrastructure/audit/mongoSecurityAuditWriter";
import { mongoBillingOverview, mongoReconciliationChanges } from "./infrastructure/mongoBillingOverview";
import { createBillingAlerts } from "./application/billingAlerts";
import { postgresAlertSignals } from "./infrastructure/postgresBillingAlerts";
import { createPlatformAiCost } from "./application/platformAiCost";
import { postgresAttemptCosts } from "./infrastructure/postgresPlatformAiCost";
import { createOwnerNotices } from "./application/ownerNotices";
import { blockedOrganizationIds, organizationBlockGate } from "../organizationBlock/organizationBlockGate";
import { activeCustomerOrganizations, mongoOwnerRecipients } from "./infrastructure/mongoOwnerRecipients";
import { defaultOwnerMailer } from "./infrastructure/ownerNoticeEmails";
import { postgresOwnerNotices } from "./infrastructure/postgresOwnerNotices";
import { billingAccounts } from "./infrastructure/billingAccounts";
import { mongoBillingOrganizations } from "./infrastructure/mongoBillingOrganizations";
import { postgresBillingEvents, postgresBillingPrices, postgresBillingSettings } from "./infrastructure/postgresBilling";
import { createStripeGateway, stripeConfigFrom, type BillingGateway } from "./infrastructure/stripeGateway";

/* Stripe is set up from the environment on first use. With no STRIPE_SECRET_KEY, billing answers
   BILLING_NOT_CONFIGURED; a key of the wrong mode (a live key without STRIPE_LIVE_MODE=true) is
   refused the same way, and logged, so no request ever reaches Stripe with it. */
const frontendUrl = (process.env.FRONTEND_URL || "http://localhost:3000").trim();
let gateway: BillingGateway | null | undefined;
const billingGateway = (): BillingGateway | null => {
  if (gateway !== undefined) return gateway;
  try {
    const config = stripeConfigFrom(process.env);
    // Live payments return customers to the dashboard: it must be a real https address.
    if (config?.livemode && !/^https:\/\//.test(frontendUrl)) throw new Error("FRONTEND_URL must be an https address when STRIPE_LIVE_MODE is true.");
    gateway = config ? createStripeGateway(config) : null;
  } catch (error) {
    console.error("billing.stripe.misconfigured", error instanceof Error ? error.message : "unknown");
    gateway = null;
  }
  return gateway;
};

export const billingSummary = createBillingSummary({
  accounts: billingAccounts,
  prices: postgresBillingPrices,
  settings: postgresBillingSettings,
  catalog: () => planCatalog(),
  gateway: billingGateway,
});

/* Phase 5a: the admin billing overview. */
export const billingOverview = createBillingOverview({
  source: mongoBillingOverview,
  prices: postgresBillingPrices,
  settings: postgresBillingSettings,
  catalog: () => planCatalog(),
});

/* Phase 5e: the staff billing alerts. */
export const billingAlerts = createBillingAlerts({
  organizations: (afterId, limit) => mongoBillingOverview.organizations(afterId, limit),
  signals: postgresAlertSignals,
  cost: (organizationId, window) => organizationCost.of(organizationId, window),
  reconciliations: mongoReconciliationChanges,
  prices: postgresBillingPrices,
  catalog: () => planCatalog(),
  audit: mongoSecurityAuditWriter,
  log: (event, details) => console.warn(event, details),
});
/* Phase 5f: what AI costs RFPilot across every organization, for staff. */
export const platformAiCost = createPlatformAiCost({
  organizations: (afterId, limit) => mongoBillingOverview.organizations(afterId, limit),
  attempts: postgresAttemptCosts,
  audit: mongoSecurityAuditWriter,
  log: (event, details) => console.warn(event, details),
});
/* Phase 5c: one organization's Usage and billing tab for staff. */
export const organizationBilling = createOrganizationBilling({
  customers: mongoBillingCustomers,
  summarize: (organizationId) => billingSummary({ organizationId, roles: [] }, { plans: false }),
  usage: (staff, organizationId, query) => organizationUsage.get(staff, organizationId, query),
  prices: postgresBillingPrices,
  gateway: billingGateway,
  audit: mongoSecurityAuditWriter,
  log: (event, details) => console.warn(event, details),
});

/* Phase 4d: emails to the Owner. */
export const ownerNotices = createOwnerNotices({
  store: postgresOwnerNotices,
  recipients: mongoOwnerRecipients,
  mailer: defaultOwnerMailer(),
  summarize: (organizationId) => billingSummary({ organizationId, roles: [] }, { plans: false }),
  activeCustomerOrganizations,
  blocked: (organizationId) => organizationBlockGate.isBlocked(organizationId),
  blockedOrganizationIds,
});

export const billing = createBilling({
  gateway: billingGateway,
  organizations: mongoBillingOrganizations,
  prices: postgresBillingPrices,
  events: postgresBillingEvents,
  settings: postgresBillingSettings,
  catalog: () => planCatalog(),
  frontendUrl,
  notify: ownerNotices.notify,
});
