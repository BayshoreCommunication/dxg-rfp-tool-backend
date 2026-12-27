import { withOrganizationTenant } from "../../usageMetering/usageLedger";
import type { AttemptCostSource } from "../application/platformAiCost";

/* Phase 5f. One organization's AI provider attempts grouped by UTC day, model and feature (counts
   and tokens only: no prompt, output, run or member), and the model prices that apply to it (the
   platform's and its own), read under its tenant (RLS). The organization filter repeats RLS. */
export const postgresAttemptCosts: AttemptCostSource = {
  async of(organizationMongoId, { from, to }) {
    try {
      return await withOrganizationTenant(organizationMongoId, async (c, organizationId) => {
        const groups = await c.query<{ day: string; model: string; feature: string; attempts: number; succeeded: number; input_tokens: string; output_tokens: string }>(
          `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, model, run_type AS feature,
                  count(*)::int AS attempts, count(*) FILTER (WHERE state = 'succeeded')::int AS succeeded,
                  coalesce(sum(input_tokens), 0)::bigint AS input_tokens, coalesce(sum(output_tokens), 0)::bigint AS output_tokens
             FROM rfpilot.ai_provider_attempts
            WHERE organization_id = $1 AND created_at >= $2 AND created_at < $3
            GROUP BY 1, 2, 3`,
          [organizationId, from, to],
        );
        const prices = await c.query<{ model: string; input_micros_per_million: string; output_micros_per_million: string; effective_from: Date }>(
          `SELECT model, input_micros_per_million, output_micros_per_million, effective_from
             FROM rfpilot.ai_model_prices
            WHERE (organization_id IS NULL OR organization_id = $1) AND effective_from < $2`,
          [organizationId, to],
        );
        return {
          groups: groups.rows.map((row) => ({
            day: row.day, model: row.model, feature: row.feature, attempts: row.attempts, succeeded: row.succeeded,
            inputTokens: Number(row.input_tokens), outputTokens: Number(row.output_tokens),
          })),
          prices: prices.rows.map((row) => ({
            model: row.model,
            inputMicrosPerMillion: Number(row.input_micros_per_million),
            outputMicrosPerMillion: Number(row.output_micros_per_million),
            effectiveFrom: new Date(row.effective_from),
          })),
        };
      });
    } catch (error) {
      if ((error as { code?: unknown })?.code === "ORGANIZATION_NOT_READY") return { groups: [], prices: [] };
      throw error;
    }
  },
};
