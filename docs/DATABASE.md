# Database and Storage

> Purpose: data ownership, consistency, and migration rules. Last updated: 2026-11-11. Owner: backend engineering.

## Ownership

| Store | Owns | Does not own |
|---|---|---|
| MongoDB | Proposal content/lifecycle and vendor submission/version authority | AI runs and queue state |
| PostgreSQL + pgvector | AI jobs/runs, evidence, conversations, reviews, knowledge, pricing, requirement/evaluation versions, audit, outbox | Proposal content authority |
| Redis | BullMQ delivery references, shared rate-limit state | Business content or durable job truth |
| Private object storage | Quarantined and clean source bytes | Public files or application authorization |

PostgreSQL tenant tables use forced row-level security. Cross-store records use external references rather than duplicating proposal content. Queue recovery starts from PostgreSQL/outbox, not Redis.

## Migrations

- PostgreSQL migrations are ordered under `migrations/postgres/` (`NNN_name.up.sql` with a matching `.down.sql`) and run through the repository migration command.
- Canonical proposal migration is non-destructive: immutable Mongo snapshots, dry-run by default, explicit tenant/run IDs, and no legacy overwrite.
- Cross-store deletion uses purge propagation and must preserve audit-safe evidence without retaining deleted business content.
- Schema changes that alter ownership or trust boundaries require an entry in [DECISIONS.md](DECISIONS.md).

## Vendor submission versions

- `VendorSubmission` is the stable proposal/vendor identity and points to the current immutable version.
- `VendorSubmissionVersion` is append-only. It stores parent/version/reason, snapshotted contact/message, ordered document manifest, source IDs, checksums, scan state, receipt time, and a tenant-scoped idempotency key.
- `VendorResponse` remains a latest-version compatibility projection until downstream analysis and inbox reads migrate. It is not version history.
- PostgreSQL migration 044 extends governed `document_sources` with `vendor_submission` purpose and Mongo submission/version linkage. Public submitters are deliberately not represented as planner users.
- `npm run backfill:vendor-submission-versions` is dry-run by default; `--apply` performs idempotent v1 projection and writes a checksummed migration-journal outcome.
- PostgreSQL migration 045 adds `requirement_sets`, `requirements`, `evaluation_matrix_versions`, `evaluation_criteria`, and idempotent registry-operation records. All five tables use forced organization RLS.
- A requirement set records the authoritative Mongo proposal version and checksum plus the accepted rendered-RFP run/checksum. Freshness is evaluated against Mongo on read; staleness does not mutate a frozen set.
- Draft/in-review requirements are editable with a set-level lock version. Database triggers reject edits/deletes to approved or superseded sets and their children; supersession links the old approved set to a newly generated draft.

## Teams and sharing

- `Team` (organization, name, archived) and `TeamMembership` (team, user, `isManager`, unique per team and user). Active team names are unique per organization, ignoring case. Archiving keeps memberships; the authenticate middleware reads managed teams from active teams only, so an archived team's managers lose its scope on their next request.
- `Proposal.teamId` (optional, indexed with `organizationId`) is the team whose managers reach the proposal.
- `RfpShare` (organization, proposal, user, `permission` view|edit, `grantedBy`; unique per proposal and user). Revoking deletes the row (the audit event keeps the record); a deactivated member's rows are kept and ignored, because actor lookups run for active members only.

## Organization Accounts: what M4, M5 and the launch gate added

Everything these milestones added is in MongoDB. None of them added a PostgreSQL migration (the latest is still 065) or a PostgreSQL table. The sections below cover each item once:

| Collection or field | Ticket | Section |
|---|---|---|
| `Proposal.lifecycle`, `ProposalStatusTransition` | ORG-403 | RFP lifecycle |
| `SupportAccessGrant` | ORG-404 | Support access grants |
| `SecurityAuditEvent` index change, `auth.login.failed` action | ORG-407 | Organization audit log |
| `Organization.plan`, `Organization.proposalsCreated` | ORG-601, ORG-603 | Plans |
| `OrganizationVendor` | ORG-606 | Organization vendor list |
| `ProposalTemplate` | ORG-604 | RFP templates |
| `OrganizationMembership.firstRfpOpenedAt`, `SecurityAuditEvent` index `{ action, createdAt }` | ORG-505 | Launch metrics |

## RFP lifecycle

- `Proposal.lifecycle` (ORG-403) holds the derived stage plus the facts it comes from: `revision` (the compare-and-set token), `stage`, `status` as of the last transition, `changedAt`, the award (`awardedAt`, `awardedByUserId`, `awardSource` manual|comparison, `awardDecisionId`), `reviewStartedAt`, `vendorsInvited` (distinct recipients of `vendor:submit` grants) and `vendorsResponded` (VendorResponse rows). Indexed as `{ organizationId, lifecycle.stage, updatedAt }`.
- `ProposalStatusTransition` is append-only (the model throws on every update path). Each row has the organization, proposal, from/to stage and status, actor type and user, reason and time. Rows outlive a deleted proposal and go only with their organization.
- The lifecycle write and its transition commit in one Mongo transaction, guarded by the proposal's status, draft and archive flags and `lifecycle.revision`.
- `npm run backfill:proposal-lifecycle` is dry-run by default. `--apply` recomputes counts, fills a missing review start or comparison award from Postgres `comparison_runs`/`comparison_decisions` under the organization's RLS context, and appends a `backfill` transition only where the stage or status changed.

## Support access grants

- `SupportAccessGrant` (ORG-404; MongoDB): organization, `proposalId` (null for the whole organization), `grantedBy`, optional `reason`, `expiresAt` (the model refuses more than 30 days from creation), `revokedAt`, `revokedBy`. Rows are never deleted. Indexed `{ organizationId, createdAt }` and `{ revokedAt, expiresAt }`. No Postgres table.
- Support activity is not a separate collection: it is the `SecurityAuditEvent` rows with action `support_access.used` in the customer's organization, joined to a grant by `metadata.grantId`.

## Helpdesk (support tickets)

- `SupportTicket`, `SupportMessage`, `SupportAttachment`, `SupportCannedReply` and `SupportTicketCounter` (MongoDB only). A ticket and all of its messages carry the `organizationId` of the customer who opened it, whoever writes the message: an RFPilot staff reply is stored in the customer's organization, not the agent's.
- `ticketNumber` comes from `SupportTicketCounter`, one sequence per organization, unique on `{ organizationId, ticketNumber }`. It is not unique across organizations and is never renumbered; the ticket `_id` is the global identifier.
- Customer reads always filter by the session's organization and the requester. The only reads without an organization filter are the RFPilot staff inbox (`findTicketInAnyOrganization`, `listTicketsInAnyOrganization`, `metricsForAllOrganizations` in `mongoSupportDeskRepository.ts`), the per-agent workload count used to assign a new ticket (`staffAgentLoads`, counts only) and the sweeper; each is marked `scope-exempt:` and `tests/tenant-scope-guard.test.js` covers both models.
- `SupportAttachment` rows and S3 keys (`support-attachments/<organizationId>/…`) belong to the uploader's organization, so an agent's upload sits under the staff organization while the message that cites it sits in the customer's. `SupportCannedReply` rows belong to the staff organization.
- Agents are `admins` accounts (`assigneeUserId` and agent `authorUserId` point there); requesters are `users` accounts in the ticket's organization.

## Organization audit log

- No new collection (ORG-407). The audit view reads `SecurityAuditEvent` for one organization, newest first, paged by `(createdAt, _id)`. The index `{ organizationId, createdAt }` is extended to `{ organizationId: 1, createdAt: -1, _id: -1 }` so that order comes from the index; Mongoose builds the new index on start-up (automatic index builds are not switched off anywhere in this repository) but never drops one, so the old two-field index (now a redundant prefix) stays on a deployed database until someone drops it by hand. Rows stay append-only; the view never writes. `auth.login.failed` is a new action on the same collection.

## Plans

- `Organization.plan` (`free_trial` | `full_access`, default `free_trial`) and `Organization.proposalsCreated` (ORG-601). The counter is incremented by one conditional update inside the transaction that inserts a proposal (`claimProposalSlot`), and nothing decrements it. Organizations that existed before ORG-601 start from the stored value, which is 0 unless set: their earlier proposals are not counted.
- Plan management (ORG-603) adds no collection or field. A plan change and its `organization.plan_changed` `SecurityAuditEvent` are written in one MongoDB transaction in the organization whose plan changed; the plan history the admin app shows is read from those events.

## Usage metering

- Migration 066 (subscriptions phase 1). `rfpilot.ai_provider_attempts.requested_by_external_user_id` names the member whose action started each live AI call (NULL for older rows, system jobs and malformed ids). Every live call site passes it through `ProviderAttemptContext.actorUserMongoId`.
- `rfpilot.credit_rules` (feature, unit `run` | `thousand_tokens`, credits, `effective_from`) and `rfpilot.ai_model_prices` (provider, model, micro-dollars per million input and output tokens, `effective_from`). `organization_id` NULL is a platform row. A tenant reads platform rows and its own and writes none (SELECT-only policy); `ai_model_prices` allows platform rows only. The column is not named `actor_external_user_id` so that tenant moves keep moving attempts with their run, not their member. Migration 066 must not be rolled back on its own while code that writes the column is deployed. Both are append-only (a trigger rejects UPDATE and DELETE): a new rate is a new row, so past usage keeps the rate in effect when it ran. Neither moves with a tenant (`STAY_TABLES`).
- The six platform credit rules seeded by 066 are the draft rates sent to DXG on 2026-12-07 (10 credits per chat reply; 1 credit per 1,000 tokens elsewhere as a placeholder). No model prices are seeded: cost is reported as unknown until staff add them.
- `src/modules/usageMetering` computes credits and cost at read time from the attempt ledger; nothing enforces a limit yet. Staff read it at `GET /api/v1/admin/organizations/:organizationId/usage`.
- Migration 067 (subscriptions phase 1b). `rfpilot.usage_events` is the append-only record of usage: `ai_run` (one per succeeded provider attempt, with feature, tokens, credits and the `credit_rule_id` that priced it), `proposal_created`, and `staff_adjustment` (signed credits, staff id and a required note). `source_ref` (`ai_attempt:<id>`, `proposal:<mongo id>`, `staff_adjustment:<org>:<key>`) is unique across organizations, so no write counts twice, including after a tenant move. `rfpilot.usage_balances` keeps per organization and calendar month (UTC) `proposals_created`, `credits_consumed` and `credits_adjusted`, changed in the same transaction as each event. Both use the standard tenant policy, an UPDATE or DELETE trigger keeps events append-only, and neither moves with a tenant (`STAY_TABLES`): usage stays with the organization that used it. The member column is `member_external_user_id`, not a doer column, for the same reason.
- AI attempts are charged after their outcome commits, in a second transaction under the run's advisory lock: each attempt adds the difference between its run's whole-credit price with and without it, so a run's attempts sum to exactly what 066's read-time calculation gives. `ai_provider_attempts.charged_credits` marks a charged attempt and moves with its run, so a moved run is never charged again. If charging fails, the attempt stays succeeded and uncharged, and `npm run backfill:usage-events` (preview by default, `--apply` to write) charges it, along with proposals the post-save recording missed and usage from before 067.
- Migration 068 (subscriptions phase 2a). `rfpilot.plans` (key, name, visibility, sort order, `retired_at`) and `rfpilot.plan_versions` (version, `draft` or `published`, `lifetime` or `monthly` allowance, `limits` and `features` as JSON objects keyed by the registry in `src/modules/entitlements/domain/planCatalog.ts`, prices in cents) are platform rows (`organization_id` must be null) that tenants can read and never write, like `credit_rules`. A trigger refuses any UPDATE or DELETE of a published version, for the table owner too; another refuses changing a plan's key or deleting a plan, and neither table can be truncated. Seeds: `free_trial` and `full_access` v1, published, equal to the plans code defined before; `starter`, `professional`, `business`, `enterprise` v1 as hidden drafts with DXG's draft numbers. Neither table moves in a tenant move.
- Migration 069 (subscriptions phase 2b). Staff edits to the plan catalog and rates go through `SECURITY DEFINER` functions (`rfpilot.catalog_create_plan`, `catalog_update_plan`, `catalog_save_draft`, `catalog_discard_draft`, `catalog_publish`, `catalog_record_move`, `catalog_add_credit_rule`, `catalog_add_model_price`, `catalog_history`) owned by the `NOLOGIN NOINHERIT` role `rfpilot_catalog_writer`, whose policies reach platform rows only (`organization_id IS NULL`). Only members of `rfpilot_catalog_editor` (`NOLOGIN`) may execute them, never PUBLIC; grant it to the API's database role after migrating (`GRANT rfpilot_catalog_editor TO <api role>`; the local stack and integration setup do this). `catalog_check_version` repeats the API's checks on limits and features inside the functions. A plan has at most one draft; saving it again updates it, and publishing makes it the plan's latest version. Rates can only take effect from now on. `rfpilot.catalog_changes` records every change (action, plan and version, staff id, reason of 3 to 500 characters, detail) and refuses UPDATE, DELETE and TRUNCATE. The down migration drops the functions, policies and table and keeps the role, since roles are cluster-wide. MongoDB: `Organization.planVersion` (integer, optional) pins an organization to a published version.
- Migration 070 (subscriptions phase 2c). `rfpilot.plan_enforcement`: one platform row per switchable plan check (`proposals`, `aiCredits`, `seats`, `teams`, `sendToVendors`, `assistant`, `investmentGuidance`, `microsoftSso`, `support`), `mode` `report_only` (default) or `enforce`; tenants read it, rows are never added or removed (trigger), and only `rfpilot.catalog_set_enforcement(gate, mode, actor, reason)` changes a mode (writer-owned, editor-executable, recorded as `enforcement_changed`). `rfpilot.plan_limit_events`: tenant rows under the tenant policy, append-only (trigger), one per refusal and per refusal a report-only check would have made (gate, enforced, plan key and version, used, allowed, period `YYYY-MM` or `lifetime`, member); it stays with the organization in a tenant move. `catalog_publish` is replaced without the monthly refusal (the free trial still keeps a lifetime allowance). A new policy lets a tenant read its own `organizations` row by `id = current_organization_id()`. MongoDB: `Organization.proposalPeriod {key, count}` (this UTC month's proposal count) and `Organization.limitSerial` (bumped by seat and team checks to serialize them).
- Migration 072 (subscriptions phase 3b). `rfpilot.billing_settings`: platform settings, one row per key, `grace_days` only (0–60, default 7), with who changed it and when; tenants read it, rows are never added or removed (trigger), and the value changes only through `rfpilot.catalog_set_grace_days(days, actor, reason)` (writer-owned, editor-executable, recorded as `billing_setting_changed` with from/to). MongoDB: `Organization.subscription.pastDueSince` (when the first failed payment was seen; indexed where set).
- Migration 073 (subscriptions phase 4d). `rfpilot.owner_notices`: tenant rows under the tenant policy, one per email to an organization's Owner (`usage_80`, `usage_100`, `payment_failed`, `plan_changed`), unique per `(organization_id, notice_key)` so each is recorded and sent once; `status` pending, sending, sent, skipped (the 80% notice once 100% is reached, no Owner, older than 3 days) or failed (retried every 15 minutes, up to 5 tries), `last_error` a code only. The payload holds counts, period and plan names: no contact details or Stripe ids; the Owner's address is read from MongoDB when the email is sent.
- Migration 071 (subscriptions phase 3a). `rfpilot.plan_version_prices`: the Stripe product and price of a published plan version per interval (`month`, `year`) and mode (`livemode`), with the amount and currency; platform rows tenants read, never changed or removed (trigger), written only by `rfpilot.catalog_record_stripe_price(key, version, interval, product, price, amount, currency, livemode, actor, reason)` (writer-owned, editor-executable, checks the version is published and the amount and currency match, a repeat is a no-op, recorded as `stripe_price_recorded`). `rfpilot.billing_events`: tenant rows under the tenant policy, one per Stripe event applied to the organization (event id unique, type, object id, mode, Stripe's time, outcome `received` → `applied` or `ignored` with a short detail); only the outcome is ever set, once (trigger), and rows are never removed; no card, address or contact details. Both stay with the organization in a tenant move. MongoDB: `Organization.stripeCustomerId` (unique when set) and `Organization.subscription {id, status, priceId, interval, currentPeriodEnd, cancelAtPeriodEnd, lastEventId, updatedAt}`.
- Held credits: `ai_provider_attempts.reserved_credits` is set when an attempt starts (a per-run feature holds its price until the run is charged; a token-priced feature holds `credit_rules.reserve_credits`, 0 for every rule today). The amount held is computed live over pending and orphaned attempts younger than 30 minutes, never stored as a total, so a crashed worker can't hold credits forever.
- Seats are not events: the staff usage read counts active memberships now.

## Organization vendor list

- `OrganizationVendor` (organization, `company`, `category`, `contacts` [`name`, `email`], `addedBy`, `archived`, `archivedAt`), ORG-606. Active company names are unique per organization, ignoring case (partial unique index with a case-insensitive collation); an archived name can be reused. Read and written only by `src/modules/organizationVendors`, always with `organizationId` in the filter (the tenant-scope guard covers the model). Legacy holding tenants have no vendor list: their members can't sign in.

## RFP templates

- `ProposalTemplate` (organization, `ownerUserId`, `scope` personal|organization, `title`, `description`, `content`, `presentationLayout`, `publishedAt`, `publishedBy`, `archived`, `archivedAt`), ORG-604. `content` is a snapshot of an RFP's content sections built by `src/modules/proposals/domain/templateSnapshot.ts` (no vendors, responses, dates, files, contacts or system fields); it is customer content and is never copied across organizations. Read and written only by `src/modules/proposalTemplates`, always with `organizationId` in the filter (the tenant-scope guard covers the model); the list query also carries the visibility rule (own personal templates, published organization templates, and for Owners and Admins every organization template). An RFP started from a template is inserted by the proposals module's `createOwned`, never by this module.

## Launch metrics

- ORG-505 adds no collection or table. `OrganizationMembership.firstRfpOpenedAt` (null until the member first opens an RFP in that organization, then never changed; like `lastSignedInAt` it doesn't bump `version`) is the only new field. `SecurityAuditEvent` gains the index `{ action, createdAt }` for counting one action across organizations.
- The report (`src/modules/launchMetrics/mongoLaunchMetricsSource.ts`) reads `Invitation`, `OrganizationMembership`, `Organization`, `SecurityAuditEvent` and `SupportAccessGrant` across all organizations and projects dates and counts only.

## Pricing data

The operator imports the proprietary workbook with `scripts/importPricingWorkbook.ts`. Import is idempotent on category, subcategory, and item label. The workbook itself stays outside git.

Detailed entity and migration history lives in the relevant `architecture/` records and source migrations; source migrations are authoritative for exact columns.
