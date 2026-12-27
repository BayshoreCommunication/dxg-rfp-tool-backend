import { withOrganizationTenant } from "../../usageMetering/usageLedger";
import type { AlertSignalSource } from "../application/billingAlerts";

/* Phase 5e. One organization's alert signals, read under its tenant (RLS): AI credits charged per
   UTC day, and the Stripe webhooks it received that never finished. Counts and dates only. The
   organization filter repeats what RLS enforces. */
export const postgresAlertSignals: AlertSignalSource = {
  async of(organizationMongoId, { from, now, stuckBefore }) {
    try {
      return await withOrganizationTenant(organizationMongoId, async (c, organizationId) => {
        const days = await c.query<{ day: string; credits: string }>(
          `SELECT to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, coalesce(sum(credits), 0)::bigint AS credits
             FROM rfpilot.usage_events
            WHERE organization_id = $1 AND event_type = 'ai_run'
              AND period_start >= date_trunc('month', $2::timestamptz AT TIME ZONE 'UTC')::date
              AND occurred_at >= $2 AND occurred_at < $3
            GROUP BY 1`,
          [organizationId, from, now],
        );
        const stuck = await c.query<{ count: string; oldest: Date | null }>(
          `SELECT count(*)::bigint AS count, min(received_at) AS oldest
             FROM rfpilot.billing_events
            WHERE organization_id = $1 AND outcome = 'received' AND received_at >= $2 AND received_at < $3`,
          [organizationId, from, stuckBefore],
        );
        return {
          days: days.rows.map((row) => ({ day: row.day, credits: Number(row.credits) })),
          stuckWebhooks: { count: Number(stuck.rows[0]?.count ?? 0), oldest: stuck.rows[0]?.oldest ? new Date(stuck.rows[0].oldest) : null },
        };
      });
    } catch (error) {
      // No Postgres record of the organization yet: no usage and no webhooks.
      if ((error as { code?: unknown })?.code === "ORGANIZATION_NOT_READY") return { days: [], stuckWebhooks: { count: 0, oldest: null } };
      throw error;
    }
  },
};
