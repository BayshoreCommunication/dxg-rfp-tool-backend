import { withPostgresTransaction } from "../../../../config/postgres";
import { withOrganizationTenant } from "../../usageMetering/usageLedger";
import { BillingError, DEFAULT_GRACE_DAYS, type BillingInterval } from "../domain/billing";
import type { BillingEvents, BillingPrices, BillingSettings } from "../application/billing";

/* Subscriptions phase 3a (migration 071). Prices are platform rows every tenant reads; only the
   catalog writer's function records one. Billing events are the organization's own rows. */

export const postgresBillingPrices: BillingPrices = {
  async priceFor(planKey, version, interval, livemode) {
    const rows = await withPostgresTransaction((c) => c.query<{ stripe_price_id: string }>(
      `SELECT pr.stripe_price_id FROM rfpilot.plan_version_prices pr
         JOIN rfpilot.plan_versions v ON v.id = pr.plan_version_id
         JOIN rfpilot.plans p ON p.id = v.plan_id
        WHERE p.key = $1 AND v.version = $2 AND pr.billing_interval = $3 AND pr.livemode = $4
          AND pr.organization_id IS NULL AND v.organization_id IS NULL AND p.organization_id IS NULL`,
      [planKey, version, interval, livemode],
    ));
    return rows.rows[0]?.stripe_price_id ?? null;
  },

  async versionOfPrice(priceId, livemode) {
    const rows = await withPostgresTransaction((c) => c.query<{ key: string; version: number }>(
      `SELECT p.key, v.version FROM rfpilot.plan_version_prices pr
         JOIN rfpilot.plan_versions v ON v.id = pr.plan_version_id
         JOIN rfpilot.plans p ON p.id = v.plan_id
        WHERE pr.stripe_price_id = $1 AND pr.livemode = $2 AND v.status = 'published'
          AND pr.organization_id IS NULL AND v.organization_id IS NULL AND p.organization_id IS NULL`,
      [priceId, livemode],
    ));
    const row = rows.rows[0];
    return row ? { planKey: row.key, version: row.version } : null;
  },

  async pricedVersion(planKey, version) {
    const rows = await withPostgresTransaction((c) => c.query<{
      name: string; status: "draft" | "published"; currency: string; price_monthly_cents: number | null; price_yearly_cents: number | null;
    }>(
      `SELECT p.name, v.status, v.currency, v.price_monthly_cents, v.price_yearly_cents
         FROM rfpilot.plan_versions v JOIN rfpilot.plans p ON p.id = v.plan_id
        WHERE p.key = $1 AND v.version = $2 AND v.organization_id IS NULL AND p.organization_id IS NULL`,
      [planKey, version],
    ));
    const row = rows.rows[0];
    if (!row) return null;
    const amounts: Partial<Record<BillingInterval, number>> = {};
    if (typeof row.price_monthly_cents === "number") amounts.month = row.price_monthly_cents;
    if (typeof row.price_yearly_cents === "number") amounts.year = row.price_yearly_cents;
    return { name: row.name, status: row.status, currency: row.currency.trim(), amounts };
  },

  async record({ planKey, version, interval, productId, priceId, amount, currency, livemode, actor, reason }) {
    try {
      await withPostgresTransaction((c) => c.query(
        "SELECT rfpilot.catalog_record_stripe_price($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        [planKey, version, interval, productId, priceId, amount, currency, livemode, actor, reason],
      ));
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "23505") throw new BillingError("CATALOG_CONFLICT", "This version already has a different Stripe price.", 409);
      if (code === "P0002") throw new BillingError("PLAN_NOT_FOUND", "The plan version was not found.", 404);
      if (code === "23514") throw new BillingError("STRIPE_PRICE_MISMATCH", "The Stripe price doesn't match the version's price.", 409);
      throw error;
    }
  },
};

export const postgresBillingEvents: BillingEvents = {
  async serialize(organizationMongoId, subscriptionId, work) {
    try {
      return await withOrganizationTenant(organizationMongoId, async (c) => {
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`rfpilot.billing:${subscriptionId}`]);
        return work();
      });
    } catch (error) {
      // An organization with no Postgres row yet: retrying won't help, so don't make Stripe retry.
      if ((error as { code?: unknown })?.code === "ORGANIZATION_NOT_READY") {
        throw new BillingError("ORGANIZATION_NOT_READY", "The organization isn't set up for billing records yet.", 409);
      }
      throw error;
    }
  },

  async receive(organizationMongoId, event, objectId) {
    return withOrganizationTenant(organizationMongoId, async (c, organizationId) => {
      await c.query(
        `INSERT INTO rfpilot.billing_events(organization_id, stripe_event_id, event_type, stripe_object_id, livemode, stripe_created_at)
         VALUES ($1,$2,$3,$4,$5, to_timestamp($6)) ON CONFLICT (stripe_event_id) DO NOTHING`,
        [organizationId, event.id, event.type, objectId, event.livemode, event.created],
      );
      const row = await c.query<{ outcome: string }>(
        "SELECT outcome FROM rfpilot.billing_events WHERE stripe_event_id = $1", [event.id],
      );
      // Not visible here: recorded for another organization. Treat it as done; it isn't ours.
      const outcome = row.rows[0]?.outcome;
      return outcome === "received" ? "new" : "done";
    });
  },

  async finish(organizationMongoId, eventId, outcome, detail) {
    await withOrganizationTenant(organizationMongoId, (c) => c.query(
      `UPDATE rfpilot.billing_events SET outcome = $2, detail = $3, applied_at = clock_timestamp()
        WHERE stripe_event_id = $1 AND outcome = 'received'`,
      [eventId, outcome, detail],
    ));
  },
};

/* Phase 3b (migration 072): the grace period after a failed payment. A platform row every tenant
   reads; only the catalog writer's function changes it, recording who and why. */
export const postgresBillingSettings: BillingSettings = {
  async graceDays() {
    const rows = await withPostgresTransaction((c) => c.query<{ value: number }>(
      "SELECT value FROM rfpilot.billing_settings WHERE key = 'grace_days' AND organization_id IS NULL",
    ));
    return rows.rows[0]?.value ?? DEFAULT_GRACE_DAYS;
  },
  async setGraceDays(days, actor, reason) {
    try {
      await withPostgresTransaction((c) => c.query("SELECT rfpilot.catalog_set_grace_days($1,$2,$3)", [days, actor, reason]));
    } catch (error) {
      if ((error as { code?: string })?.code === "23514") {
        throw new BillingError("INVALID_GRACE_DAYS", "The grace period is a whole number of days from 0 to 60.", 400);
      }
      throw error;
    }
  },
};
