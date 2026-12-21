import type { PoolClient } from "pg";
import { v7 as uuidv7 } from "uuid";
import { withPostgresTransaction } from "../../../config/postgres";
import { checkCredits, loadCreditPlan, type CreditPlan } from "../entitlements/infrastructure/postgresCreditLimit";
import type { LimitEvent } from "../entitlements/domain/limits";
import { recordPlanLimitEvents } from "../entitlements/infrastructure/postgresPlanLimitEvents";
import { PlanLimitReachedError } from "../entitlements/domain/plans";
import { creditsToReserve, lockAiRun, recordAiAttemptUsage } from "../usageMetering/usageLedger";

// Billing-safety ledger for live provider calls. Each attempt is committed in
// its own transaction BEFORE the provider is invoked, so a worker crash after
// the call leaves a durable 'pending_call' row (later marked 'orphaned') and a
// retried run cannot silently re-charge the provider without an audit trail.
export type ProviderAttemptContext = {
  runType: "proposal_context" | "proposal_draft" | "conversation_chat" | "vendor_response_analyze" | "platform_assistant" | "vendor_requirement_facts";
  runId: string;
  organizationId: string;
  /** Mongo id of the member whose action started the run; null for system jobs. Recorded for usage reporting. */
  actorUserMongoId?: string | null;
};

const MONGO_ID = /^[0-9a-f]{24}$/;
const actorOf = (ctx: ProviderAttemptContext): string | null =>
  ctx.actorUserMongoId && MONGO_ID.test(ctx.actorUserMongoId) ? ctx.actorUserMongoId : null;

export type ProviderAttempt = { id: string; fingerprint: string; idempotencyKey: string; attemptNumber: number };

const tenant = async (c: PoolClient, organizationId: string) => {
  await c.query("SELECT set_config('app.organization_id',$1,true)", [organizationId]);
};

const lockRun = (c: PoolClient, ctx: ProviderAttemptContext) => lockAiRun(c, ctx.runType, ctx.runId);

export const beginProviderAttempt = async (
  ctx: ProviderAttemptContext,
  call: { provider: string; model: string; operation: "extractStructured" | "generateFromEvidence"; idempotencyPhase?: string },
): Promise<ProviderAttempt> => {
  try {
    // The plan is read before the transaction, so nothing slow runs while its locks are held.
    const plan = await loadCreditPlan(ctx.organizationId);
    const { attempt, overAllowance } = await recordAttempt(ctx, call, plan);
    // report_only: recorded after the commit, best effort; a failed record never fails the call.
    if (overAllowance) await recordPlanLimitEvents([overAllowance]);
    return attempt;
  } catch (error) {
    // The credit check refused (enforce): nothing was recorded and the provider is not called.
    // The refusal is recorded on its own, after the rollback.
    if (error instanceof PlanLimitReachedError && error.event) await recordPlanLimitEvents([error.event]);
    throw error;
  }
};

const recordAttempt = async (
  ctx: ProviderAttemptContext,
  call: { provider: string; model: string; operation: "extractStructured" | "generateFromEvidence"; idempotencyPhase?: string },
  plan: CreditPlan | null,
): Promise<{ attempt: ProviderAttempt; overAllowance: LimitEvent | null }> =>
  withPostgresTransaction(async (c) => {
    await tenant(c, ctx.organizationId);
    // One intelligence run may issue several provider calls concurrently. The
    // attempt number is allocated from the rows already stored for that run,
    // so serialize only this short allocation transaction to prevent two
    // callers from choosing the same number (and tripping the unique index).
    // Provider requests still run concurrently after this transaction commits.
    await lockRun(c, ctx);
    await c.query(
      "UPDATE rfpilot.ai_provider_attempts SET state='orphaned',updated_at=now() WHERE run_type=$1 AND run_id=$2 AND state='pending_call'",
      [ctx.runType, ctx.runId],
    );
    const prior = await c.query<{ n: number }>(
      "SELECT count(*)::int n FROM rfpilot.ai_provider_attempts WHERE run_type=$1 AND run_id=$2",
      [ctx.runType, ctx.runId],
    );
    const attemptNumber = Number(prior.rows[0]?.n ?? 0) + 1;
    const id = uuidv7();
    const fingerprint = `${ctx.runType}:${ctx.runId}:${attemptNumber}`;
    // Attempt fingerprints remain unique audit rows, while the provider key is
    // stable for one logical phase of an idempotent run. A worker retry can
    // therefore be recorded as a new attempt without charging for a duplicate
    // broad/recovery generation when the provider honors idempotency keys.
    const idempotencyKey = `${ctx.runType}:${ctx.runId}:${call.idempotencyPhase ?? call.operation}`;
    // Credits held while the call is in flight; they stop counting once the attempt settles.
    const reserved = await creditsToReserve(c, { organizationId: ctx.organizationId, feature: ctx.runType, runId: ctx.runId, at: new Date() });
    // The plan's AI credit check (subscriptions phase 2c), after the run lock: it takes the
    // organization's lock, and the order run then organization is the same everywhere.
    const overAllowance = plan
      ? await checkCredits(c, plan, { organizationId: ctx.organizationId, reserving: reserved, memberUserMongoId: actorOf(ctx) })
      : null;
    await c.query(
      "INSERT INTO rfpilot.ai_provider_attempts(id,organization_id,run_type,run_id,attempt_number,attempt_fingerprint,state,provider,model,operation,requested_by_external_user_id,reserved_credits) VALUES($1,$2,$3,$4,$5,$6,'pending_call',$7,$8,$9,$10,$11)",
      [id, ctx.organizationId, ctx.runType, ctx.runId, attemptNumber, fingerprint, call.provider, call.model, call.operation, actorOf(ctx), reserved],
    );
    return { attempt: { id, fingerprint, idempotencyKey, attemptNumber }, overAllowance };
  });

export const completeProviderAttempt = async (
  ctx: ProviderAttemptContext,
  attemptId: string,
  outcome: {
    state: "succeeded" | "failed";
    inputTokens?: number | null;
    outputTokens?: number | null;
    providerRequestId?: string | null;
    errorCode?: string | null;
  },
): Promise<void> => {
  // The outcome commits on its own, exactly as before usage was metered, so nothing in usage
  // recording can lose what the provider billed. clock_timestamp(): the moment it completed.
  await withPostgresTransaction(async (c) => {
    await tenant(c, ctx.organizationId);
    await c.query(
      "UPDATE rfpilot.ai_provider_attempts SET state=$2,input_tokens=$3,output_tokens=$4,provider_request_id=$5,error_code=$6,updated_at=clock_timestamp() WHERE id=$1",
      [attemptId, outcome.state, outcome.inputTokens ?? null, outcome.outputTokens ?? null, outcome.providerRequestId ?? null, outcome.errorCode ?? null],
    );
  });
  if (outcome.state !== "succeeded") return;
  // Then its usage, under the run's lock (taken before any row, as beginProviderAttempt does). If
  // this fails the attempt stays succeeded with no charge, and the usage backfill charges it.
  try {
    await withPostgresTransaction(async (c) => {
      await tenant(c, ctx.organizationId);
      await lockRun(c, ctx);
      await recordAiAttemptUsage(c, { organizationId: ctx.organizationId, feature: ctx.runType, runId: ctx.runId, attemptId });
    });
  } catch (failure) {
    const code = (failure as { code?: unknown })?.code;
    console.error("Usage recording error: a succeeded AI call was not charged; run the usage backfill.", typeof code === "string" ? code : "unknown");
  }
};
