import { sendTransactionalEmail } from "../../../../utils/emailService";
import {
  emailButton,
  emailFinePrint,
  emailHeading,
  emailEyebrow,
  emailParagraph,
  escapeEmailHtml as escape,
  renderEmailLayout,
} from "../../../../utils/emailLayout";
import type { OwnerEmail, OwnerMailer, OwnerNotice, UsagePayload } from "../application/ownerNotices";

/* Phase 4d. The Owner emails' words. Each says what happened, what it means for the organization's
   work, and links to Plan & billing, where the Owner acts. A stop ("AI features are paused") is
   promised only when the plan check enforces it, as on the dashboard. */

export type RenderedEmail = { subject: string; text: string; html: string };

const dashboardUrl = (path: string) => `${(process.env.FRONTEND_URL || "http://localhost:3000").split(",")[0].trim().replace(/\/+$/, "")}${path}`;

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
export const dateLabel = (iso: string): string => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
};
/** The first day of the month after `period` ("YYYY-MM"), when a monthly allowance resets. */
export const resetDateOf = (period: string | null): string | null => {
  const match = period ? /^(\d{4})-(\d{2})$/.exec(period) : null;
  if (!match) return null;
  return dateLabel(new Date(Date.UTC(Number(match[1]), Number(match[2]), 1)).toISOString());
};

const count = (value: number) => Math.round(value).toLocaleString("en-US");
const noun = (meter: UsagePayload["meter"], value: number) =>
  meter === "proposals" ? (value === 1 ? "proposal" : "proposals") : value === 1 ? "AI credit" : "AI credits";

type Parts = { subject: string; eyebrow: string; heading: string; lines: string[]; button: string };

const usage = (notice: Extract<OwnerNotice, { kind: "usage_80" | "usage_100" }>, organization: string): Parts => {
  const { meter, used, limit, period, enforced, planName } = notice.payload;
  const monthly = period !== null;
  const when = monthly ? " this month" : "";
  const reset = resetDateOf(period);
  const resets = reset ? ` Your allowance resets on ${reset}.` : "";
  const includes = `${count(limit)} ${noun(meter, limit)} the ${planName} plan includes${when}`;
  if (notice.kind === "usage_80") {
    return {
      subject: `${organization} has used ${count(used)} of ${count(limit)} ${noun(meter, limit)}${when}`,
      eyebrow: "Plan usage",
      heading: `You're close to your plan's ${meter === "proposals" ? "proposal limit" : "AI credits"}`,
      lines: [`${organization} has used ${count(used)} of the ${includes}.${resets}`, "Upgrade on Plan & billing for a larger allowance."],
      button: "See plans",
    };
  }
  const stopped = meter === "proposals" ? "New proposals can't be created" : "AI features are paused";
  return {
    subject: meter === "proposals" ? `${organization} has reached its proposal limit` : `${organization} has used all its AI credits`,
    eyebrow: "Plan usage",
    heading: meter === "proposals" ? "Your plan's proposal limit is reached" : "Your plan's AI credits are used up",
    lines: enforced
      ? [`${organization} has used all ${includes}. ${stopped} until you upgrade${reset ? " or the allowance resets" : ""}.${resets}`, "Existing proposals and their content stay as they are."]
      : [`${organization} has used all ${includes}.${resets}`, "Upgrade on Plan & billing for a larger allowance."],
    button: "Choose a plan",
  };
};

const parts = (notice: OwnerNotice, organization: string): Parts => {
  switch (notice.kind) {
    case "usage_80":
    case "usage_100":
      return usage(notice, organization);
    case "payment_failed": {
      const by = notice.payload.graceEndsAt ? dateLabel(notice.payload.graceEndsAt) : "";
      return {
        subject: `Your RFPilot payment for ${organization} failed`,
        eyebrow: "Billing",
        heading: "Your last payment failed",
        lines: [
          `We couldn't take the latest payment for ${organization}'s ${notice.payload.planName} plan.`,
          `Update your card${by ? ` by ${by}` : ""} to keep the plan. After that, ${organization} moves to the free trial's limits until it pays. Nothing is deleted.`,
        ],
        button: "Update your card",
      };
    }
    case "plan_changed": {
      const { fromPlanName, toPlanName, reason } = notice.payload;
      switch (reason) {
        case "subscribed":
          return {
            subject: `${organization} is now on the ${toPlanName} plan`,
            eyebrow: "Billing",
            heading: `Welcome to ${toPlanName}`,
            lines: [`${organization}'s subscription is active, and its ${toPlanName} allowances apply now.`, "Stripe emails your receipt. Your invoices are on Plan & billing under Manage billing."],
            button: "See your plan",
          };
        case "changed":
          return {
            subject: `${organization} moved to the ${toPlanName} plan`,
            eyebrow: "Billing",
            heading: "Your plan has changed",
            lines: [`${organization} moved from ${fromPlanName ?? "its previous plan"} to ${toPlanName}. The new allowances apply now.`],
            button: "See your plan",
          };
        case "canceled":
          return {
            subject: `${organization}'s RFPilot subscription has ended`,
            eyebrow: "Billing",
            heading: "Your subscription has ended",
            lines: [`${organization} is back on the ${toPlanName} plan's limits. Nothing is deleted.`, "You can subscribe again at any time on Plan & billing."],
            button: "See plans",
          };
        case "payment_failed":
          return {
            subject: `${organization} has moved to the ${toPlanName} plan's limits`,
            eyebrow: "Billing",
            heading: "Your plan is paused until you pay",
            lines: [`The payment for ${organization}'s ${fromPlanName ?? "plan"} wasn't made within the grace period, so it's on the ${toPlanName} plan's limits for now. Nothing is deleted.`, "Paying the open invoice restores the plan."],
            button: "Update your card",
          };
      }
    }
  }
};

export const renderOwnerEmail = (email: OwnerEmail): RenderedEmail => {
  const organization = email.organizationName || "Your organization";
  const { subject, eyebrow, heading, lines, button } = parts(email.notice, organization);
  const url = dashboardUrl("/settings/billing");
  const greeting = email.to.name ? `Hi ${email.to.name},` : "Hi,";
  const why = `You're getting this because you're the Owner of ${organization} on RFPilot.`;
  return {
    subject,
    text: [greeting, "", ...lines, "", `${button}: ${url}`, "", why].join("\n"),
    html: renderEmailLayout({
      preheader: lines[0],
      helpUrl: dashboardUrl("/help"),
      body: `${emailEyebrow(escape(eyebrow))}${emailHeading(escape(heading))}`
        + emailParagraph(escape(greeting))
        + lines.map((line) => emailParagraph(escape(line))).join("")
        + `<div style="margin:26px 0 0;">${emailButton(escape(button), escape(url))}</div>`
        + emailFinePrint(escape(why)),
    }),
  };
};

// Test runs never send email; tests read what would have gone out.
const recorded: Array<OwnerEmail & { rendered: RenderedEmail }> = [];
export const recordedOwnerEmails = (): ReadonlyArray<OwnerEmail & { rendered: RenderedEmail }> => recorded;
export const clearRecordedOwnerEmails = (): void => {
  recorded.length = 0;
};

export const createOwnerMailer = (send: typeof sendTransactionalEmail = sendTransactionalEmail): OwnerMailer => ({
  async send(email) {
    await send({ to: email.to.email, ...renderOwnerEmail(email) });
  },
});

export const defaultOwnerMailer = (): OwnerMailer =>
  process.env.NODE_ENV === "test"
    ? { async send(email) { recorded.push({ ...email, rendered: renderOwnerEmail(email) }); } }
    : createOwnerMailer();
