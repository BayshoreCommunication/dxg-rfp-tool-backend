import { createNotification } from "./notificationService";
import Proposal from "../modal/proposalsModel";
import type { IProposal } from "../modal/proposalsModel";
import Settings from "../modal/settingsModel";
import { proposalLifecycle } from "../src/modules/proposalLifecycle/composition";
import { blockedOrganizationIds } from "../src/modules/organizationBlock/organizationBlockGate";

/* Organization block (owner decision, 2026-11-18): the maintenance crons below leave an
   organization that RFPilot staff blocked exactly as it is. Nothing of it expires, is purged,
   swept, reminded or emailed while the block lasts; each job treats it like any other on its
   first run after a reactivation. A failed read of the blocked set fails that run (caught and
   logged like any other error of the job), so nothing destructive is done on a guess. */

// mongoose.Types.ObjectId, named through the model this file already imports (no new import).
type ProposalObjectId = NonNullable<IProposal["organizationId"]>;

const parseExpiryDays = (expirySetting?: string): number | null => {
  if (!expirySetting || typeof expirySetting !== "string") return null;
  const match = expirySetting.match(/(\d+)/);
  if (!match) return null;
  const days = parseInt(match[1], 10);
  return Number.isFinite(days) && days > 0 ? days : null;
};

export const runExpirationCheck = async () => {
  try {
    // Expiry is a published-proposal lifecycle: it closes something vendors can
    // see. isActive defaults to true, so unsubmitted drafts were being swept up
    // too — warned about, then auto-expired to "rejected" a week after creation
    // even though they had never left the planner's hands.
    const activeProposals = await Proposal.find({
      isActive: true,
      status: { $ne: "unsubmitted" },
    });
    const settingsByUserId = new Map<string, any>();
    const blocked = await blockedOrganizationIds();
    
    for (const proposal of activeProposals) {
      // organization-block: no expiry warning and no expiry for a blocked organization.
      if (proposal.organizationId && blocked.has(String(proposal.organizationId))) continue;
      const userId = proposal.userId;
      const userIdText = userId ? String(userId) : "";
      let settings = userIdText ? settingsByUserId.get(userIdText) : null;
      if (!settings && userIdText) {
        settings = await Settings.findOne({ userId });
        settingsByUserId.set(userIdText, settings);
      }
      const expirySetting = settings?.proposals?.expiryDate;
      const days = parseExpiryDays(expirySetting);
      if (!days) continue;

      const creationDate = new Date(proposal.createdAt);
      const expiryDate = new Date(creationDate.getTime() + days * 24 * 60 * 60 * 1000);
      const now = new Date();
      const msUntilExpiry = expiryDate.getTime() - now.getTime();
      const proposalTitle = proposal.event?.eventName?.trim() || "Untitled Proposal";

      if (userIdText && msUntilExpiry > 0 && msUntilExpiry <= 24 * 60 * 60 * 1000) {
        const expiryDay = expiryDate.toISOString().slice(0, 10);
        await createNotification({
          userId: userIdText,
          proposalId: String(proposal._id),
          type: "proposal_expiring_soon",
          title: "Proposal expires tomorrow",
          message: `"${proposalTitle}" will expire on ${expiryDate.toLocaleDateString()}.`,
          dedupeKey: `proposal-expiring-soon:${proposal._id}:${expiryDay}`,
          metadata: {
            expiryDate: expiryDate.toISOString(),
          },
        });
      }

      if (now > expiryDate) {
        proposal.isActive = false;
        proposal.isOpen = false;
        proposal.status = "rejected";
        // save() writes only the modified paths, so it can't clobber a concurrent lifecycle write.
        await proposal.save();
        if (proposal.organizationId) {
          await proposalLifecycle.record({
            organizationId: String(proposal.organizationId),
            proposalId: String(proposal._id),
            actor: { type: "system" },
            reason: "expired",
          });
        }
        if (userIdText) {
          await createNotification({
            userId: userIdText,
            proposalId: String(proposal._id),
            type: "proposal_expired",
            title: "Proposal expired",
            message: `"${proposalTitle}" has expired and is now closed.`,
            dedupeKey: `proposal-expired:${proposal._id}`,
            metadata: {
              expiryDate: expiryDate.toISOString(),
            },
          });
        }
        console.log(`[Cron] Auto-expired proposal ${proposal._id}`);
      }
    }
  } catch (error) {
    console.error(`[Cron] Proposal expiration error:`, error);
  }
};

export const purgeArchivedProposals = async () => {
  try {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    // organization-block: an archived proposal of a blocked organization is not purged.
    const blocked = await blockedOrganizationIds();
    const { purgeProposalArtifacts, finishStrandedProposalPurges } = await import("../src/modules/dataFoundation/purgeProposalArtifacts");
    const candidates = (await Proposal.find({ isArchived: true, archivedAt: { $lte: thirtyDaysAgo } })
      .select("_id organizationId")
      .lean<{ _id: ProposalObjectId; organizationId?: ProposalObjectId }[]>())
      .filter((doc) => !blocked.has(String(doc.organizationId ?? "")));
    if (candidates.length) {
      // Marked BEFORE anything is removed, and never unmarked: the first purge step cannot be
      // undone, so from this write on the proposal can be deleted but not restored or edited. The
      // filter repeats "archived", so a proposal restored since the read above is not marked,
      // and only the ones that are marked go any further.
      const stillArchived = { _id: { $in: candidates.map((doc) => doc._id) }, isArchived: true };
      await Proposal.updateMany({ ...stillArchived, purgeStarted: { $ne: true } }, { $set: { purgeStarted: true, purgeStartedAt: new Date() } }, { timestamps: false });
      const doomed = await Proposal.find({ ...stillArchived, purgeStarted: true })
        .select("_id organizationId")
        .lean<{ _id: ProposalObjectId; organizationId?: ProposalObjectId }[]>();
      // Propagate to private storage and Postgres source rows BEFORE the Mongo
      // delete. Done the other way round, a crash between the two steps strands
      // document bytes with nothing left to identify them; this order leaves the
      // authoritative record in place so the next run retries.
      const purged = await purgeProposalArtifacts(doomed.map((doc) => ({ proposalMongoId: String(doc._id), organizationMongoId: String(doc.organizationId ?? "") })).filter((row) => row.organizationMongoId));
      // A proposal whose sources could not all be tombstoned keeps its Mongo
      // record, which is what makes the next run retry it.
      const unfinished = new Set(purged.filter((row) => !row.complete).map((row) => row.proposalMongoId));
      const ids = doomed.filter((doc) => !unfinished.has(String(doc._id))).map((doc) => doc._id);
      if (unfinished.size > 0) {
        console.error(`[Cron] Archive purge kept ${unfinished.size} proposal(s) whose source documents were not fully removed; they are retried on the next run`);
      }
      if (ids.length) {
        const result = await Proposal.deleteMany({ _id: { $in: ids }, isArchived: true, purgeStarted: true });
        if (result.deletedCount > 0) {
          console.log(`[Cron] Purged ${result.deletedCount} archived proposal(s) older than 30 days`);
        }
      }
    }
    // Purges that stopped half way and whose proposal this sweep can no longer see (a planner's
    // permanent delete removes the MongoDB record even when storage failed). Blocked
    // organizations are left out here as above.
    const stranded = await finishStrandedProposalPurges({ excludedOrganizationMongoIds: blocked });
    if (stranded.completed > 0 || stranded.incomplete > 0) {
      console.log(`[Cron] Stranded proposal purges: ${stranded.completed} finished, ${stranded.incomplete} still pending`);
    }
  } catch (error) {
    console.error("[Cron] Archive purge error:", error);
  }
};

const runRetentionSweep = async () => {
  try {
    const { sweepExpiredArtifacts, retentionSweepEnabled } = await import(
      "../src/modules/dataFoundation/retentionSweeper"
    );
    if (!retentionSweepEnabled()) return;
    const result = await sweepExpiredArtifacts();
    const total = Object.values(result.deleted).reduce((sum, n) => sum + n, 0);
    console.log(
      `[Cron] Retention sweep ${result.dryRun ? "(dry run)" : "applied"}: ${total} row(s) across ${result.organizations} organization(s)`,
      result.deleted,
    );
  } catch (error) {
    console.error("[Cron] Retention sweep error:", error);
  }
};

export const runVendorDraftCleanup = async () => {
  try {
    const { cleanupExpiredVendorResponseDrafts } = await import(
      "../src/modules/vendorResponses/composition"
    );
    const result = await cleanupExpiredVendorResponseDrafts();
    if (result.drafts > 0) {
      console.log(
        `[Cron] Vendor draft cleanup processed ${result.drafts} draft(s): ${result.deletedDocuments} document(s) deleted, ${result.retainedDocuments} retained, ${result.failedDocuments} pending retry`,
      );
    }
  } catch {
    // Do not print provider errors, object keys, filenames, or draft payloads.
    console.error("[Cron] Vendor draft cleanup failed");
  }
};

// ORG-109: proposals whose owner is no longer an active member of the proposal's organization.
// The PRD tracks "orphaned RFPs = 0"; a non-zero count needs a reassignment. Counts only, no ids.
export const runOrphanedProposalCheck = async () => {
  try {
    const { findOrphanedProposals } = await import("../src/modules/tenancy/migrationVerification");
    const result = await findOrphanedProposals({ sampleSize: 0 });
    if (result.total > 0) {
      console.warn(`[Cron] Orphaned proposals: ${result.total} across ${result.byOrganization.length} organization(s)`);
    } else {
      console.log("[Cron] Orphaned proposals: 0");
    }
  } catch {
    console.error("[Cron] Orphaned proposal check failed");
  }
};

// ORG-204: expire invitations, queue the day-six reminder, and send or retry invitation email.
// Counts only: never addresses or links.
export const runInvitationSweep = async () => {
  try {
    const { sweepInvitations } = await import("../src/modules/invitations/composition");
    const result = await sweepInvitations();
    if (result.expired || result.remindersQueued || result.sent || result.failed) {
      console.log(
        `[Cron] Invitations: ${result.expired} expired, ${result.remindersQueued} reminder(s) queued, ${result.sent} email(s) sent, ${result.failed} failed`,
      );
    }
  } catch {
    console.error("[Cron] Invitation sweep failed");
  }
};

// ORG-305: verifies pending domains and re-checks verified ones weekly. Each run takes the
// domains whose next check is due; removing a TXT record un-verifies on the re-check.
export const runDomainVerificationSweep = async () => {
  try {
    const { domainVerification } = await import("../src/modules/domainVerification/composition");
    const result = await domainVerification.sweep({ limit: 200 });
    if (result.skipped) {
      console.log("[Cron] Domain verification: previous sweep still running, skipped");
      return;
    }
    if (result.checked > 0 || result.failed > 0) {
      console.log(`[Cron] Domain verification: ${result.checked} checked, ${result.verified} verified, ${result.unverified} unverified, ${result.pending} pending, ${result.failed} failed`);
    }
  } catch {
    console.error("[Cron] Domain verification sweep failed");
  }
};

// Subscriptions phase 3b. Hourly: organizations past their grace period after a failed payment;
// and, when the last full check finished over 23 hours ago (so a worker restarted more often than
// daily still runs it), every live subscription. Both re-read Stripe; with Stripe not set up they
// do nothing. A run still going (Stripe slow) isn't started twice. Counts only: never customer or
// card details.
let billingRunning = false;
let lastReconciledAt = 0;
export const runBillingChecks = async () => {
  if (billingRunning) return;
  billingRunning = true;
  try {
    const { billing } = await import("../src/modules/billing/composition");
    for (const kind of ["grace", "reconcile"] as const) {
      if (kind === "reconcile" && Date.now() - lastReconciledAt <= 23 * 60 * 60 * 1000) continue;
      try {
        const result = kind === "grace" ? await billing.sweepGrace() : await billing.reconcile();
        if (kind === "reconcile") lastReconciledAt = Date.now();
        if (result.checked > 0) {
          console.log(`[Cron] Billing ${kind}: ${result.checked} checked, ${result.applied} updated, ${result.unchanged} unchanged, ${result.failed} failed${result.stopped ? ", stopped after repeated failures" : ""}`);
        }
      } catch (error) {
        const code = (error as { code?: unknown })?.code;
        if (code === "BILLING_NOT_CONFIGURED") return;
        console.error(`[Cron] Billing ${kind} failed`, typeof code === "string" ? code : (error as { name?: unknown })?.name ?? "unknown");
      }
    }
  } catch {
    console.error("[Cron] Billing checks failed");
  } finally {
    billingRunning = false;
  }
};

// Subscriptions phase 4d. Hourly: emails to each organization's Owner at 80% and 100% of the
// proposals or AI credits its plan includes, and a retry of any Owner email that failed to send.
// Counts only.
let ownerNoticesRunning = false;
export const runOwnerNotices = async () => {
  if (ownerNoticesRunning) return;
  ownerNoticesRunning = true;
  try {
    const { ownerNotices } = await import("../src/modules/billing/composition");
    const result = await ownerNotices.sweep();
    if (result.recorded > 0 || result.sent > 0 || result.failed > 0 || result.errors > 0) {
      console.log(`[Cron] Owner emails: ${result.checked} organizations checked, ${result.recorded} new, ${result.sent} sent, ${result.failed} failed to send, ${result.errors} errors${result.stopped ? ", stopped after repeated errors" : ""}`);
    }
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    console.error("[Cron] Owner emails failed", typeof code === "string" ? code : (error as { name?: unknown })?.name ?? "unknown");
  } finally {
    ownerNoticesRunning = false;
  }
};

export const startCronJobs = () => {
  // Run once immediately on startup
  runExpirationCheck();
  purgeArchivedProposals();

  // Run every 12 hours
  setInterval(() => {
    runExpirationCheck();
  }, 12 * 60 * 60 * 1000);

  // Run archive purge once per day (24 hours)
  setInterval(() => {
    purgeArchivedProposals();
  }, 24 * 60 * 60 * 1000);

  // Retention enforcement, once per day. Deny-by-default and dry-run by
  // default: RETENTION_SWEEP_ENABLED turns on reporting, RETENTION_SWEEP_APPLY
  // is the separate decision to actually delete. Not run on startup — a
  // deletion pass should happen on a predictable schedule, not on every deploy.
  setInterval(() => {
    void runRetentionSweep();
  }, 24 * 60 * 60 * 1000);

  // Draft cleanup is intentionally not run during process startup. It is a
  // deletion workflow and should execute on the predictable daily schedule.
  setInterval(() => {
    void runVendorDraftCleanup();
  }, 24 * 60 * 60 * 1000);

  // Every 15 minutes: a failed invitation email is retried within the hour, and the day-six
  // reminder goes out within 15 minutes of the invitation having a day left.
  void runInvitationSweep();
  setInterval(() => {
    void runInvitationSweep();
  }, 15 * 60 * 1000);

  void runDomainVerificationSweep();
  setInterval(() => {
    void runDomainVerificationSweep();
  }, 15 * 60 * 1000);

  // An organization past its grace period falls back within the hour; every subscription is
  // compared with Stripe once a day, so a lost webhook is caught.
  // Starts a few minutes after the worker, so a deploy doesn't add Stripe calls to its own start.
  setTimeout(() => {
    void runBillingChecks();
  }, 5 * 60 * 1000);
  setInterval(() => {
    void runBillingChecks();
  }, 60 * 60 * 1000);

  // After the billing checks have had a chance to apply Stripe's state.
  setTimeout(() => {
    void runOwnerNotices();
  }, 10 * 60 * 1000);
  setInterval(() => {
    void runOwnerNotices();
  }, 60 * 60 * 1000);

  // Read-only, so it also runs on startup and gives a deploy an immediate reading.
  void runOrphanedProposalCheck();
  setInterval(() => {
    void runOrphanedProposalCheck();
  }, 24 * 60 * 60 * 1000);
};
