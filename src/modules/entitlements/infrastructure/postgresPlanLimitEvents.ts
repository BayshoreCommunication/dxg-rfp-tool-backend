import type { PoolClient } from "pg";
import { withOrganizationTenant } from "../../usageMetering/usageLedger";
import type { LimitEvent } from "../domain/limits";

/* Records what a plan check decided (subscriptions phase 2c): each refusal, and each refusal a
   report_only check would have made. Recording never decides anything and never fails the request:
   a check that can't record still answers as its switch says. Rows are written under the tenant
   policy of the organization that was checked (rfpilot.plan_limit_events, migration 070). */

const MONGO_ID = /^[0-9a-f]{24}$/;

const insert = (c: PoolClient, organizationId: string, event: LimitEvent) =>
  c.query(
    `INSERT INTO rfpilot.plan_limit_events(organization_id, gate, enforced, plan_key, plan_version, used, allowed, period, member_external_user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      organizationId,
      event.gate,
      event.enforced,
      event.planKey,
      event.planVersion,
      event.used,
      event.allowed,
      event.period,
      event.memberUserMongoId && MONGO_ID.test(event.memberUserMongoId) ? event.memberUserMongoId : null,
    ],
  );

/* At most one event per organization, check and outcome (refused or reported) every 10 minutes per
   process: an organization's own members, sending request after request, can't fill its table.
   Staff read the events as "this check fired for this organization", not as a request count. */
const EVENT_EVERY_MS = 10 * 60_000;
const MAX_REMEMBERED = 10_000;
const lastRecorded = new Map<string, number>();
const due = (event: LimitEvent, now = Date.now()): boolean => {
  const key = `${event.organizationMongoId}:${event.gate}:${event.enforced}`;
  const last = lastRecorded.get(key);
  if (last !== undefined && now - last < EVENT_EVERY_MS) return false;
  if (lastRecorded.size >= MAX_REMEMBERED) lastRecorded.clear();
  lastRecorded.set(key, now);
  return true;
};

/** For tests: forget which events were recorded. */
export const resetPlanLimitEventThrottleForTests = (): void => lastRecorded.clear();

/** On its own, after the work it describes: best effort, throttled (see `due`). */
export const recordPlanLimitEvents = async (events: readonly LimitEvent[]): Promise<void> => {
  for (const event of events) {
    if (!due(event)) continue;
    try {
      await withOrganizationTenant(event.organizationMongoId, (c, organizationId) => insert(c, organizationId, event));
    } catch (error) {
      console.error("Plan limit event not recorded:", event.gate, error instanceof Error ? error.message : "unknown");
    }
  }
};
