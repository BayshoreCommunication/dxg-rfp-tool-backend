import { withOrganizationTenant } from "../../usageMetering/usageLedger";
import { MAX_ATTEMPTS, type OwnerNotice, type OwnerNoticeStore, type StoredNotice } from "../application/ownerNotices";

/* Phase 4d. rfpilot.owner_notices (migration 073), always under the tenant of the organization the
   notice is for: the organization's MongoDB id resolves its Postgres id inside the transaction. */

/** A send not finished after this (the process stopped mid-send) is tried again. */
const STUCK_AFTER = "30 minutes";
/** A failed send waits this long before the next try. */
const RETRY_AFTER = "15 minutes";

export const postgresOwnerNotices: OwnerNoticeStore = {
  async record(organizationMongoId, notice, status = "pending") {
    return withOrganizationTenant(organizationMongoId, async (c, organizationId) => {
      const inserted = await c.query(
        `INSERT INTO rfpilot.owner_notices(organization_id, notice_key, kind, payload, status)
         VALUES ($1,$2,$3,$4::jsonb,$5)
         ON CONFLICT (organization_id, notice_key) DO NOTHING`,
        [organizationId, notice.key, notice.kind, JSON.stringify(notice.payload), status],
      );
      return (inserted.rowCount ?? 0) === 1;
    });
  },

  async claim(organizationMongoId) {
    return withOrganizationTenant(organizationMongoId, async (c, organizationId) => {
      const rows = await c.query<{ id: string; notice_key: string; kind: OwnerNotice["kind"]; payload: Record<string, unknown>; created_at: Date; attempts: number }>(
        `UPDATE rfpilot.owner_notices n
            SET status = 'sending', attempts = n.attempts + 1, claimed_at = clock_timestamp()
          WHERE n.id IN (
            SELECT id FROM rfpilot.owner_notices
             WHERE organization_id = $1
               AND (status = 'pending'
                    OR (status = 'sending' AND claimed_at < clock_timestamp() - $2::interval)
                    OR (status = 'failed' AND attempts < $4 AND claimed_at < clock_timestamp() - $3::interval))
             ORDER BY created_at
             LIMIT 20
             FOR UPDATE SKIP LOCKED)
         RETURNING n.id, n.notice_key, n.kind, n.payload, n.created_at, n.attempts`,
        [organizationId, STUCK_AFTER, RETRY_AFTER, MAX_ATTEMPTS],
      );
      return rows.rows
        .sort((a, b) => a.created_at.getTime() - b.created_at.getTime())
        .map((row) => ({ id: row.id, key: row.notice_key, kind: row.kind, payload: row.payload, createdAt: row.created_at, attempts: row.attempts }) as StoredNotice);
    });
  },

  async finish(organizationMongoId, id, outcome, error) {
    await withOrganizationTenant(organizationMongoId, (c, organizationId) =>
      c.query(
        `UPDATE rfpilot.owner_notices
            SET status = $3, last_error = $4, sent_at = CASE WHEN $3 = 'sent' THEN clock_timestamp() ELSE sent_at END
          WHERE organization_id = $1 AND id = $2 AND status = 'sending'`,
        [organizationId, id, outcome, error],
      ));
  },
};
