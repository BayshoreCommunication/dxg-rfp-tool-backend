"use strict";
// Subscriptions phase 4d: emails to the Owner (80% / 100% usage, failed payment, plan change).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createOwnerNotices, usageNoticesOf, STALE_AFTER_MS } = require("../src/modules/billing/application/ownerNotices");
const { renderOwnerEmail, resetDateOf } = require("../src/modules/billing/infrastructure/ownerNoticeEmails");

const root = path.join(__dirname, "..");
const ORG = "64b7f0c2a1b2c3d4e5f60718";
const OTHER = "64b7f0c2a1b2c3d4e5f60719";
const NOW = new Date("2026-12-14T12:00:00Z");

const summary = (usage = {}, extra = {}) => ({
  plan: { key: "starter", name: "Starter", allowancePeriod: "monthly" },
  exempt: false,
  period: "2026-12",
  usage: {
    proposals: { used: 2, limit: 10, enforced: false },
    aiCredits: { used: 100, limit: 500, enforced: false },
    seats: { used: 1, limit: 5, enforced: false },
    teams: { used: 0, limit: 2, enforced: false },
    ...usage,
  },
  ...extra,
});

/** An in-memory store with the table's behaviour: unique keys, claim and finish. */
const memoryStore = () => {
  const rows = [];
  let serial = 0;
  return {
    rows,
    async record(organizationId, notice, status = "pending") {
      if (rows.some((row) => row.organizationId === organizationId && row.key === notice.key)) return false;
      serial += 1;
      rows.push({ ...notice, id: `n${serial}`, organizationId, status, attempts: 0, createdAt: new Date(NOW), error: null });
      return true;
    },
    async claim(organizationId) {
      const due = rows.filter((row) => row.organizationId === organizationId && (row.status === "pending" || (row.status === "failed" && row.attempts < 5)));
      for (const row of due) { row.status = "sending"; row.attempts += 1; }
      return due.map(({ organizationId: _o, status: _s, error: _e, ...row }) => ({ ...row }));
    },
    async finish(organizationId, id, outcome, error) {
      const row = rows.find((entry) => entry.organizationId === organizationId && entry.id === id && entry.status === "sending");
      if (row) { row.status = outcome; row.error = error; }
    },
  };
};

const setup = (options = {}) => {
  const store = options.store ?? memoryStore();
  const sent = [];
  const logs = [];
  let summaries = options.summaries ?? { [ORG]: summary({ proposals: { used: 8, limit: 10, enforced: false } }) };
  const notices = createOwnerNotices({
    store,
    recipients: {
      async of(id) {
        if (options.noOwner) return { organizationName: "Acme", owners: [] };
        return { organizationName: id === ORG ? "Acme <Events>" : "Other", owners: [{ email: `owner-${id.slice(-2)}@example.test`, name: "Dana" }] };
      },
    },
    mailer: { async send(email) { if (options.failSend) throw new Error("smtp down"); sent.push(email); } },
    summarize: async (id) => {
      if (options.failSummary?.includes(id)) throw Object.assign(new Error("db"), { code: "ECONNREFUSED" });
      return summaries[id] ?? null;
    },
    activeCustomerOrganizations: async (afterId, _limit, except) => (afterId ? [] : (options.organizations ?? [ORG]).filter((id) => !except.includes(id))),
    blocked: async (id) => options.blocked?.includes(id) ?? false,
    blockedOrganizationIds: async () => new Set(options.blocked ?? []),
    now: () => options.now ?? NOW,
    log: (message, detail) => logs.push([message, detail]),
  });
  return { notices, store, sent, logs, setSummaries: (value) => { summaries = value; } };
};

test("usage notices: 80% exactly, not rounded; at 100% the 80% key is kept from being sent; exempt and unlimited give none", () => {
  assert.deepEqual(usageNoticesOf(summary({ aiCredits: { used: 399, limit: 500, enforced: true } })), []);
  const [eighty] = usageNoticesOf(summary({ aiCredits: { used: 400, limit: 500, enforced: true } }));
  assert.deepEqual(eighty, {
    status: "pending",
    notice: { kind: "usage_80", key: "usage:aiCredits:2026-12:500:80", payload: { meter: "aiCredits", used: 400, limit: 500, period: "2026-12", enforced: true, planName: "Starter" } },
  });
  const full = usageNoticesOf(summary({ proposals: { used: 10, limit: 10, enforced: false } }));
  assert.deepEqual(full.map(({ notice, status }) => [notice.key, status]), [["usage:proposals:2026-12:10:100", "pending"], ["usage:proposals:2026-12:10:80", "skipped"]]);
  assert.deepEqual(usageNoticesOf(summary({ proposals: { used: 3, limit: 2, enforced: true } }, { period: null })).map(({ notice }) => notice.key)[0], "usage:proposals:lifetime:2:100");
  assert.deepEqual(usageNoticesOf(summary({ proposals: { used: 10, limit: 10 } }, { exempt: true })), []);
  assert.deepEqual(usageNoticesOf(summary({ proposals: { used: 50, limit: null }, aiCredits: null })), []);
  assert.deepEqual(usageNoticesOf(summary({ proposals: { used: 0, limit: 0 } })), [], "a plan without proposals isn't 'used all 0'");
});

test("sweep: each notice is recorded and sent once; a later 100% still goes out; the 80% email after it does not", async () => {
  const t = setup();
  const first = await t.notices.sweep();
  assert.deepEqual(first, { checked: 1, recorded: 1, sent: 1, failed: 0, errors: 0, stopped: false });
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0].notice.kind, "usage_80");
  assert.equal(t.sent[0].to.email, "owner-18@example.test");
  await t.notices.sweep();
  assert.equal(t.sent.length, 1, "the hourly check doesn't send the same email again");

  t.setSummaries({ [ORG]: summary({ proposals: { used: 10, limit: 10, enforced: false } }) });
  await t.notices.sweep();
  assert.deepEqual(t.sent.map((email) => email.notice.kind), ["usage_80", "usage_100"]);

  const fresh = setup({ summaries: { [ORG]: summary({ aiCredits: { used: 500, limit: 500, enforced: true } }) } });
  await fresh.notices.sweep();
  fresh.setSummaries({ [ORG]: summary({ aiCredits: { used: 450, limit: 500, enforced: true } }) });
  await fresh.notices.sweep();
  assert.deepEqual(fresh.sent.map((email) => email.notice.kind), ["usage_100"], "credits released below 100% don't bring an 80% email after the 100% one");
});

test("delivery: a failed send is retried and reported; no Owner or a stale notice is dropped; a blocked organization gets nothing", async () => {
  const failing = setup({ failSend: true });
  const result = await failing.notices.sweep();
  assert.equal(result.failed, 1);
  assert.equal(failing.store.rows[0].status, "failed");
  assert.equal(failing.store.rows[0].error, "SEND_FAILED");
  assert.equal(failing.logs[0][0], "billing.owner_notice.send_failed");
  assert.doesNotMatch(JSON.stringify(failing.logs), /@|Acme/, "logs carry no address or organization name");

  const noOwner = setup({ noOwner: true });
  await noOwner.notices.sweep();
  assert.equal(noOwner.store.rows[0].status, "skipped");
  assert.equal(noOwner.store.rows[0].error, "NO_OWNER");

  const late = setup({ now: new Date(NOW.getTime() + STALE_AFTER_MS + 1) });
  await late.store.record(ORG, { kind: "payment_failed", key: "payment_failed:sub_1:x", payload: { planName: "Starter", graceEndsAt: null } });
  await late.notices.deliver(ORG);
  assert.equal(late.store.rows[0].error, "STALE");
  assert.equal(late.sent.length, 0);

  const swept = setup({ blocked: [ORG] });
  assert.equal((await swept.notices.sweep()).checked, 0, "the hourly check leaves a blocked organization out of its list");
  const blocked = setup({ blocked: [ORG] });
  await blocked.notices.notify(ORG, { kind: "payment_failed", key: "payment_failed:sub_1:y", payload: { planName: "Starter", graceEndsAt: null } });
  assert.equal(blocked.sent.length, 0);
  assert.equal(blocked.store.rows[0].status, "pending", "it waits until the organization is unblocked");
});

test("notify: records then sends; the same key twice sends once; a store failure never reaches billing", async () => {
  const t = setup();
  const notice = { kind: "plan_changed", key: "plan:sub_1:pro:1:evt_1", payload: { fromPlanName: "Starter", toPlanName: "Pro", reason: "changed" } };
  await t.notices.notify(ORG, notice);
  await t.notices.notify(ORG, notice);
  assert.equal(t.sent.length, 1);
  const broken = setup({ store: { async record() { throw Object.assign(new Error("down"), { code: "ECONNREFUSED" }); } } });
  await assert.doesNotReject(broken.notices.notify(ORG, notice));
  assert.equal(broken.logs[0][0], "billing.owner_notice.failed");
});

test("sweep: one organization failing doesn't stop the others; five in a row stop the run", async () => {
  const some = setup({ organizations: [OTHER, ORG], failSummary: [OTHER] });
  const result = await some.notices.sweep();
  assert.equal(result.errors, 1);
  assert.equal(some.sent.length, 1, "the next organization still gets its email");
  const ids = Array.from({ length: 7 }, (_, i) => `64b7f0c2a1b2c3d4e5f6072${i}`);
  const down = setup({ organizations: ids, failSummary: ids });
  assert.equal((await down.notices.sweep()).stopped, true);
});

test("emails: the stop is promised only when enforced; escaped; the word is proposal; a link to Plan & billing", () => {
  const to = { email: "dana@example.test", name: "Dana" };
  const usage = (kind, meter, enforced, period = "2026-12") => renderOwnerEmail({
    to, organizationName: "Acme <Events>",
    notice: { kind, key: "k", payload: { meter, used: meter === "aiCredits" ? 500 : 10, limit: meter === "aiCredits" ? 500 : 10, period, enforced, planName: "Starter" } },
  });
  const paused = usage("usage_100", "aiCredits", true);
  assert.match(paused.text, /AI features are paused until you upgrade or the allowance resets\. Your allowance resets on 1 January 2027\./);
  assert.equal(paused.subject, "Acme <Events> has used all its AI credits");
  assert.match(paused.html, /Acme &lt;Events&gt;/);
  assert.doesNotMatch(paused.html, /Acme <Events>/);
  assert.match(paused.text, /\/settings\/billing/);
  const soft = usage("usage_100", "aiCredits", false);
  assert.doesNotMatch(soft.text, /paused|can't/);
  assert.match(soft.text, /Upgrade on Plan & billing for a larger allowance\./);
  const lifetime = usage("usage_100", "proposals", true, null);
  assert.match(lifetime.text, /New proposals can't be created until you upgrade\./);
  assert.doesNotMatch(lifetime.text, /resets/);
  assert.match(usage("usage_80", "proposals", false).subject, /has used 10 of 10 proposals this month/);

  const failed = renderOwnerEmail({ to, organizationName: "Acme", notice: { kind: "payment_failed", key: "k", payload: { planName: "Starter", graceEndsAt: "2026-12-21T12:00:00.000Z" } } });
  assert.match(failed.text, /Update your card by 21 December 2026 to keep the plan\. .*Nothing is deleted\./);
  for (const reason of ["subscribed", "changed", "canceled", "payment_failed"]) {
    const email = renderOwnerEmail({ to, organizationName: "Acme", notice: { kind: "plan_changed", key: "k", payload: { fromPlanName: "Starter", toPlanName: "Pro", reason } } });
    assert.ok(email.subject && email.text.includes("Hi Dana,"), reason);
    assert.doesNotMatch(`${email.subject} ${email.text}`, /\bRFPs?\b/, "customer copy says proposal, never RFP");
  }
  assert.equal(resetDateOf("2026-12"), "1 January 2027");
  assert.equal(resetDateOf(null), null);
});

test("wiring: migration 073 keeps tenants apart; billing tells the Owner; the cron worker runs the hourly check", () => {
  const up = fs.readFileSync(path.join(root, "migrations/postgres/073_owner_notices.up.sql"), "utf8");
  assert.match(up, /ENABLE ROW LEVEL SECURITY/);
  assert.match(up, /FORCE ROW LEVEL SECURITY/);
  assert.match(up, /UNIQUE \(organization_id, notice_key\)/);
  assert.match(up, /organization_id = rfpilot\.current_organization_id\(\)/);
  assert.doesNotMatch(up.replace(/--.*$/gm, ""), /email|customer/i, "no contact details or Stripe ids stored");
  const composition = fs.readFileSync(path.join(root, "src/modules/billing/composition.ts"), "utf8");
  assert.match(composition, /notify: ownerNotices\.notify/);
  const cron = fs.readFileSync(path.join(root, "utils/cronJobs.ts"), "utf8");
  assert.match(cron, /void runOwnerNotices\(\);\n  \}, 60 \* 60 \* 1000\)/);
});
