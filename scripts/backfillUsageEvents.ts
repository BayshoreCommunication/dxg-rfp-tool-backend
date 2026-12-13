import "../config/env";
import mongoose from "mongoose";
import connectDB from "../config/db";
import { closePostgres } from "../config/postgres";
import Organization from "../modal/organizationModel";
import Proposal from "../modal/proposalsModel";
import { USAGE_FEATURES, UsageMeteringError, type UsageFeature } from "../src/modules/usageMetering/domain";
import { lockAiRun, recordAiAttemptUsage, recordUsageEvent, withOrganizationTenant } from "../src/modules/usageMetering/usageLedger";

// Usage backfill (subscriptions phase 1b). Records usage events for what happened before the usage
// ledger existed, and for anything live recording missed: succeeded AI attempts with no event, and
// proposals with no event (proposals live in MongoDB and are recorded after they are saved).
// Reporting only: past usage is counted in each month's totals, nobody is charged for it.
// Safe to re-run: every event is unique on its source, so a second run records nothing new.
// Usage events are append-only, so preview first (the default) and pass --apply to write.

const args = process.argv.slice(2);
const value = (name: string) => args.find((arg) => arg.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
const apply = args.includes("--apply");
const organizationMongoId = value("organization-id");

type Pending = { aiAttempts: Array<{ id: string; feature: UsageFeature; runId: string }>; proposals: Array<{ id: string; userId: string | null; createdAt: Date }> };

const pendingFor = async (orgMongoId: string): Promise<Pending> => {
  const proposals = await Proposal.find({ organizationId: orgMongoId })
    .select("_id userId createdAt")
    .lean<Array<{ _id: mongoose.Types.ObjectId; userId?: unknown; createdAt?: Date }>>();
  return withOrganizationTenant(orgMongoId, async (c, organizationId) => {
    const attempts = await c.query<{ id: string; run_type: string; run_id: string }>(
      `SELECT a.id, a.run_type, a.run_id FROM rfpilot.ai_provider_attempts a
        WHERE a.organization_id=$1 AND a.state='succeeded' AND a.charged_credits IS NULL
        ORDER BY a.updated_at, a.attempt_number`,
      [organizationId],
    );
    const recorded = new Set((await c.query<{ source_ref: string }>(
      "SELECT source_ref FROM rfpilot.usage_events WHERE organization_id=$1 AND event_type='proposal_created'",
      [organizationId],
    )).rows.map((row) => row.source_ref));
    return {
      aiAttempts: attempts.rows
        .filter((row) => (USAGE_FEATURES as readonly string[]).includes(row.run_type))
        .map((row) => ({ id: row.id, feature: row.run_type as UsageFeature, runId: row.run_id })),
      proposals: proposals
        .filter((proposal) => !recorded.has(`proposal:${String(proposal._id)}`))
        .map((proposal) => ({
          id: String(proposal._id),
          userId: proposal.userId ? String(proposal.userId) : null,
          createdAt: proposal.createdAt instanceof Date ? proposal.createdAt : proposal._id.getTimestamp(),
        })),
    };
  });
};

const applyFor = async (orgMongoId: string, pending: Pending) => {
  let aiEvents = 0;
  let proposalEvents = 0;
  // One transaction per attempt, under the run's lock, exactly as live recording charges it.
  for (const attempt of pending.aiAttempts) {
    const recorded = await withOrganizationTenant(orgMongoId, async (c, organizationId) => {
      await lockAiRun(c, attempt.feature, attempt.runId);
      return recordAiAttemptUsage(c, { organizationId, feature: attempt.feature, runId: attempt.runId, attemptId: attempt.id });
    });
    if (recorded) aiEvents += 1;
  }
  for (const proposal of pending.proposals) {
    const recorded = await withOrganizationTenant(orgMongoId, (c, organizationId) =>
      recordUsageEvent(c, {
        organizationId,
        eventType: "proposal_created",
        memberUserMongoId: proposal.userId,
        quantity: 1,
        credits: 0,
        sourceRef: `proposal:${proposal.id}`,
        occurredAt: proposal.createdAt,
      }));
    if (recorded) proposalEvents += 1;
  }
  return { aiEvents, proposalEvents };
};

const main = async () => {
  if (args.includes("--help")) {
    console.log("Usage: npm run backfill:usage-events -- [--organization-id=<mongo-id>] [--apply]\nPreviews by default; --apply writes the missing usage events.");
    return;
  }
  if (organizationMongoId !== undefined && !mongoose.isValidObjectId(organizationMongoId)) throw new Error("--organization-id must be a valid id");
  await connectDB();
  const organizations = organizationMongoId
    ? [{ _id: organizationMongoId }]
    : await Organization.find({}).select("_id").lean<Array<{ _id: unknown }>>();
  const report: Array<Record<string, unknown>> = [];
  for (const organization of organizations) {
    const id = String(organization._id);
    try {
      const pending = await pendingFor(id);
      // Proposal candidates can include ones a tenant move brought here that are already recorded
      // under their first organization: applying skips those, and reports only what it recorded.
      const row: Record<string, unknown> = { organizationId: id, aiAttempts: pending.aiAttempts.length, proposalCandidates: pending.proposals.length };
      if (apply && (pending.aiAttempts.length || pending.proposals.length)) Object.assign(row, await applyFor(id, pending));
      report.push(row);
    } catch (error) {
      if (error instanceof UsageMeteringError && error.code === "ORGANIZATION_NOT_READY") {
        report.push({ organizationId: id, skipped: "not in PostgreSQL" });
        continue;
      }
      throw error;
    }
  }
  console.log(JSON.stringify({ mode: apply ? "apply" : "preview", organizations: report }, null, 2));
};

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => undefined);
    await closePostgres().catch(() => undefined);
  });
