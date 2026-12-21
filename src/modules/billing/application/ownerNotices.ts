import type { BillingSummary, Meter } from "./billingSummary";

/* Subscriptions phase 4d: emails to an organization's Owner.
   - 80% and 100% of the proposals or AI credits its plan includes (the hourly check, from the same
     numbers the Plan & billing page shows),
   - a failed payment and a plan change (what the Stripe webhook and the billing checks apply).
   Renewal receipts and invoices are Stripe's own customer emails.

   Each notice has a key, unique per organization, so it is recorded once however often the same
   thing is seen, and sent once: recording and sending are separate steps, and a send that fails is
   retried by the next hourly check. A notice too old to be useful is dropped, not sent late. */

export type UsageMeterKey = "proposals" | "aiCredits";

export type UsagePayload = {
  meter: UsageMeterKey;
  used: number;
  limit: number;
  /** "YYYY-MM" for a monthly allowance, null for a lifetime one. */
  period: string | null;
  /** Reaching the limit refuses the action (phase 2c switch on, or a lifetime allowance). */
  enforced: boolean;
  planName: string;
};
export type PaymentFailedPayload = { planName: string; graceEndsAt: string | null };
export type PlanChangeReason = "subscribed" | "changed" | "canceled" | "payment_failed";
export type PlanChangedPayload = { fromPlanName: string | null; toPlanName: string; reason: PlanChangeReason };

export type OwnerNotice =
  | { kind: "usage_80" | "usage_100"; key: string; payload: UsagePayload }
  | { kind: "payment_failed"; key: string; payload: PaymentFailedPayload }
  | { kind: "plan_changed"; key: string; payload: PlanChangedPayload };

export type StoredNotice = OwnerNotice & { id: string; createdAt: Date; attempts: number };

export interface OwnerNoticeStore {
  /** Records the notice unless its key is already there. `status: "skipped"` records a key so it is
      never sent (the 80% notice once 100% has been reached). True when the row is new. */
  record(organizationId: string, notice: OwnerNotice, status?: "pending" | "skipped"): Promise<boolean>;
  /** Claims the organization's notices that are due to send (pending, a failed one whose last try
      was a while ago, one stuck sending), oldest first. A claimed notice isn't claimed again until
      it is finished or the claim is old. */
  claim(organizationId: string, now: Date): Promise<StoredNotice[]>;
  finish(organizationId: string, id: string, outcome: "sent" | "skipped" | "failed", error: string | null): Promise<void>;
}

export type OwnerRecipient = { email: string; name: string | null };
export interface OwnerRecipients {
  /** The organization's name and its active Owners who can sign in, or null when it isn't active. */
  of(organizationId: string): Promise<{ organizationName: string; owners: OwnerRecipient[] } | null>;
}

export type OwnerEmail = { to: OwnerRecipient; organizationName: string; notice: OwnerNotice };
export interface OwnerMailer {
  send(email: OwnerEmail): Promise<void>;
}

export const MAX_ATTEMPTS = 5;
/** Older than this, a notice isn't worth sending: the Owner sees the state on the dashboard. */
export const STALE_AFTER_MS = 3 * 24 * 60 * 60 * 1000;

const meterNotices = (meterKey: UsageMeterKey, meter: Meter | null, summary: BillingSummary): Array<{ notice: OwnerNotice; status: "pending" | "skipped" }> => {
  if (!meter || meter.limit === null || meter.limit <= 0) return [];
  const { used, limit } = meter;
  // Exact, as the dashboard banner: 399 of 500 is not yet 80%.
  if (used < limit * 0.8) return [];
  const period = summary.period;
  // The limit is in the key: a plan change or a staff adjustment that moves it starts afresh.
  const base = `usage:${meterKey}:${period ?? "lifetime"}:${limit}`;
  const payload: UsagePayload = { meter: meterKey, used, limit, period, enforced: meter.enforced, planName: summary.plan.name };
  if (used >= limit) {
    return [
      { notice: { kind: "usage_100", key: `${base}:100`, payload }, status: "pending" },
      // Seen at 100% first, or credits held by a call released below it: the 80% email would be late news.
      { notice: { kind: "usage_80", key: `${base}:80`, payload }, status: "skipped" },
    ];
  }
  return [{ notice: { kind: "usage_80", key: `${base}:80`, payload }, status: "pending" }];
};

/** The usage notices a billing summary calls for. None for an organization without plan limits. */
export const usageNoticesOf = (summary: BillingSummary) =>
  summary.exempt ? [] : [...meterNotices("proposals", summary.usage.proposals, summary), ...meterNotices("aiCredits", summary.usage.aiCredits, summary)];

export const createOwnerNotices = (dependencies: {
  store: OwnerNoticeStore;
  recipients: OwnerRecipients;
  mailer: OwnerMailer;
  /** The organization's billing summary without the plan offers, or null when it has none. */
  summarize: (organizationId: string) => Promise<BillingSummary | null>;
  /** Active customer organizations in id order after `afterId`, leaving out `exceptOrganizationIds`. */
  activeCustomerOrganizations: (afterId: string | null, limit: number, exceptOrganizationIds: readonly string[]) => Promise<string[]>;
  /** organization-block: one organization, for a notice sent straight away. */
  blocked: (organizationId: string) => Promise<boolean>;
  /** organization-block: every blocked organization, left out of the hourly check's list. */
  blockedOrganizationIds?: () => Promise<ReadonlySet<string>>;
  now?: () => Date;
  log?: (message: string, detail: Record<string, unknown>) => void;
}) => {
  const { store, recipients, mailer } = dependencies;
  const now = dependencies.now ?? (() => new Date());
  const log = dependencies.log ?? ((message, detail) => console.warn(message, detail));

  /** Sends the organization's due notices to each of its Owners. Never throws for one notice. */
  const deliver = async (organizationId: string) => {
    const counts = { sent: 0, skipped: 0, failed: 0 };
    // A blocked organization gets nothing; its notices wait (and go stale) until it is unblocked.
    if (await dependencies.blocked(organizationId)) return counts;
    const due = await store.claim(organizationId, now());
    if (due.length === 0) return counts;
    const target = await recipients.of(organizationId);
    for (const notice of due) {
      const finish = async (outcome: "sent" | "skipped" | "failed", error: string | null) => {
        counts[outcome] += 1;
        await store.finish(organizationId, notice.id, outcome, error);
      };
      if (now().getTime() - notice.createdAt.getTime() > STALE_AFTER_MS) { await finish("skipped", "STALE"); continue; }
      if (!target || target.owners.length === 0) { await finish("skipped", "NO_OWNER"); continue; }
      const { attempts } = notice;
      const email = { kind: notice.kind, key: notice.key, payload: notice.payload } as OwnerNotice;
      const results = await Promise.allSettled(target.owners.map((to) =>
        mailer.send({ to, organizationName: target.organizationName, notice: email })));
      if (results.every((result) => result.status === "rejected")) {
        log("billing.owner_notice.send_failed", { organizationId, kind: notice.kind, attempt: attempts });
        await finish("failed", attempts >= MAX_ATTEMPTS ? "GAVE_UP" : "SEND_FAILED");
      } else {
        // Sent once any Owner got it: a retry would send a second copy to those who did.
        await finish("sent", null);
      }
    }
    return counts;
  };

  /** Records a notice and tries to send it straight away; the hourly check retries a failed send.
      Never throws: billing goes on whatever happens to its email. */
  const notify = async (organizationId: string, notice: OwnerNotice) => {
    try {
      if (await store.record(organizationId, notice)) await deliver(organizationId);
    } catch (error) {
      log("billing.owner_notice.failed", { organizationId, kind: notice.kind, code: (error as { code?: unknown })?.code ?? null });
    }
  };

  return {
    notify,
    deliver,

    /** Hourly (cron worker): records the usage notices each organization's meters call for, then
        sends what is due. One organization failing doesn't stop the others; counts only. */
    async sweep() {
      const counts = { checked: 0, recorded: 0, sent: 0, failed: 0, errors: 0, stopped: false };
      let afterId: string | null = null;
      let errorsInARow = 0;
      // organization-block: a blocked organization is left out of the list itself, so nothing is
      // recorded or sent for it; its notices wait until it is unblocked.
      const blocked = (await dependencies.blockedOrganizationIds?.()) ?? new Set<string>();
      for (let page = 0; page < 10_000; page += 1) {
        const batch = await dependencies.activeCustomerOrganizations(afterId, 100, [...blocked]);
        if (batch.length === 0) break;
        for (const organizationId of batch) {
          counts.checked += 1;
          try {
            const summary = await dependencies.summarize(organizationId);
            for (const { notice, status } of summary ? usageNoticesOf(summary) : []) {
              if ((await store.record(organizationId, notice, status)) && status === "pending") counts.recorded += 1;
            }
            const delivered = await deliver(organizationId);
            counts.sent += delivered.sent;
            counts.failed += delivered.failed;
            errorsInARow = 0;
          } catch (error) {
            const code = (error as { code?: unknown })?.code;
            // No Postgres record yet: nothing has been used.
            if (code === "ORGANIZATION_NOT_READY" || code === "ORGANIZATION_NOT_FOUND") continue;
            counts.errors += 1;
            errorsInARow += 1;
            log("billing.owner_notice.sweep_failed", { organizationId, code: typeof code === "string" ? code : null });
            // The database or MongoDB is down: stop rather than fail every organization.
            if (errorsInARow >= 5) {
              counts.stopped = true;
              return counts;
            }
          }
        }
        afterId = batch[batch.length - 1];
        if (batch.length < 100) break;
      }
      return counts;
    },
  };
};

export type OwnerNotices = ReturnType<typeof createOwnerNotices>;
