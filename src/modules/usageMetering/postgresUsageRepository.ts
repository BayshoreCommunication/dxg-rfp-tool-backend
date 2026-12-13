import {
  USAGE_FEATURES,
  type CreditRule,
  type MeteredRun,
  type ModelPrice,
  type UsageFeature,
} from "./domain";
import { loadBalances, recordUsageEvent, reservedCredits, withOrganizationTenant, type UsageBalance } from "./usageLedger";

export type UsageData = {
  runs: MeteredRun[];
  rules: CreditRule[];
  prices: ModelPrice[];
  /** Recorded totals for each month in the window (usage_balances). */
  balances: UsageBalance[];
  /** Credits held right now by AI calls in flight. */
  reservedCredits: number;
};

export type StaffAdjustment = {
  organizationMongoId: string;
  credits: number;
  note: string;
  staffUserMongoId: string;
  idempotencyKey: string;
  at: Date;
};

export interface UsageRepository {
  /** AI runs started in [from, to) for one organization, with the credit rules and model prices
      that apply to it. The organization is set as the tenant, so RLS limits every read to it. */
  load(input: { organizationMongoId: string; from: Date; to: Date }): Promise<UsageData>;
  /** Records a staff credit adjustment once per idempotency key; false when already recorded. */
  adjust(input: StaffAdjustment): Promise<boolean>;
}

const num = (value: unknown): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const isFeature = (value: string): value is UsageFeature => (USAGE_FEATURES as readonly string[]).includes(value);

type PartRow = {
  run_type: string; run_id: string; model: string; requester: string | null; first_attempt: number;
  started_at: Date; succeeded_at: Date | null; attempts: number; unsettled: number;
  s_in: string; s_out: string; b_in: string; b_out: string;
};

/** Folds per-model rows into one run each: credits are charged per run, cost per model. */
export const runsFromParts = (rows: PartRow[]): MeteredRun[] => {
  const runs = new Map<string, MeteredRun & { firstAttempt: number }>();
  for (const row of rows) {
    if (!isFeature(row.run_type)) continue;
    const key = `${row.run_type}:${row.run_id}`;
    const startedAt = new Date(row.started_at);
    const succeededAt = row.succeeded_at ? new Date(row.succeeded_at) : null;
    const part = { model: row.model, billedInputTokens: num(row.b_in), billedOutputTokens: num(row.b_out) };
    const run = runs.get(key);
    if (!run) {
      runs.set(key, {
        feature: row.run_type, runId: row.run_id, actorUserMongoId: row.requester, firstAttempt: num(row.first_attempt),
        startedAt, succeededAt, attempts: num(row.attempts), unsettledAttempts: num(row.unsettled),
        succeededInputTokens: num(row.s_in), succeededOutputTokens: num(row.s_out), parts: [part],
      });
      continue;
    }
    // The member is the one who started the run's first attempt.
    if (num(row.first_attempt) < run.firstAttempt) { run.firstAttempt = num(row.first_attempt); run.actorUserMongoId = row.requester; }
    if (startedAt < run.startedAt) run.startedAt = startedAt;
    if (succeededAt && (!run.succeededAt || succeededAt < run.succeededAt)) run.succeededAt = succeededAt;
    run.attempts += num(row.attempts);
    run.unsettledAttempts += num(row.unsettled);
    run.succeededInputTokens += num(row.s_in);
    run.succeededOutputTokens += num(row.s_out);
    run.parts.push(part);
  }
  return [...runs.values()].map(({ firstAttempt: _firstAttempt, ...run }) => run);
};

export const postgresUsageRepository: UsageRepository = {
  adjust: (input) =>
    withOrganizationTenant(input.organizationMongoId, (c, organizationId) =>
      recordUsageEvent(c, {
        organizationId,
        eventType: "staff_adjustment",
        quantity: 1,
        credits: input.credits,
        // Source refs are unique across organizations, so the key is scoped to this one.
        sourceRef: `staff_adjustment:${input.organizationMongoId}:${input.idempotencyKey}`,
        staffUserMongoId: input.staffUserMongoId,
        note: input.note,
        occurredAt: input.at,
      })),
  load: ({ organizationMongoId, from, to }) =>
    withOrganizationTenant(organizationMongoId, async (c, organizationId) => {
      // One row per run and model. A succeeded attempt's updated_at is when it completed; pending
      // and orphaned attempts carry no token counts, so they are counted, not priced.
      const parts = await c.query<PartRow>(
        `SELECT run_type, run_id, model,
                (array_agg(requested_by_external_user_id ORDER BY attempt_number))[1] AS requester,
                min(attempt_number)::int AS first_attempt,
                min(created_at) AS started_at,
                min(updated_at) FILTER (WHERE state='succeeded') AS succeeded_at,
                count(*)::int AS attempts,
                count(*) FILTER (WHERE state IN ('pending_call','orphaned'))::int AS unsettled,
                coalesce(sum(input_tokens) FILTER (WHERE state='succeeded'),0)::bigint AS s_in,
                coalesce(sum(output_tokens) FILTER (WHERE state='succeeded'),0)::bigint AS s_out,
                coalesce(sum(input_tokens),0)::bigint AS b_in,
                coalesce(sum(output_tokens),0)::bigint AS b_out
           FROM rfpilot.ai_provider_attempts
          WHERE organization_id=$1 AND created_at>=$2 AND created_at<$3
          GROUP BY run_type, run_id, model`,
        [organizationId, from, to],
      );
      // The organization filter repeats what RLS enforces, so a role that bypasses RLS still can't
      // pick up another organization's custom rate.
      const rules = await c.query<{ scoped: boolean; feature: string; unit: "run" | "thousand_tokens"; credits: string; effective_from: Date }>(
        `SELECT organization_id IS NOT NULL AS scoped, feature, unit, credits, effective_from
           FROM rfpilot.credit_rules
          WHERE (organization_id IS NULL OR organization_id=$1) AND effective_from<$2`,
        [organizationId, to],
      );
      const prices = await c.query<{ model: string; input_micros_per_million: string; output_micros_per_million: string; effective_from: Date }>(
        `SELECT model, input_micros_per_million, output_micros_per_million, effective_from
           FROM rfpilot.ai_model_prices WHERE organization_id IS NULL AND effective_from<$1`,
        [to],
      );
      return {
        balances: await loadBalances(c, organizationId, from, to),
        reservedCredits: await reservedCredits(c, organizationId),
        runs: runsFromParts(parts.rows),
        rules: rules.rows.filter((row) => isFeature(row.feature)).map((row) => ({
          organizationScoped: row.scoped,
          feature: row.feature as UsageFeature,
          unit: row.unit,
          credits: num(row.credits),
          effectiveFrom: new Date(row.effective_from),
        })),
        prices: prices.rows.map((row) => ({
          model: row.model,
          inputMicrosPerMillion: num(row.input_micros_per_million),
          outputMicrosPerMillion: num(row.output_micros_per_million),
          effectiveFrom: new Date(row.effective_from),
        })),
      };
    }),
};
