import Admin, { type AdminAccountRole } from "../../../../../modal/adminModel";
import Organization from "../../../../../modal/organizationModel";
import { createNotification } from "../../../../../utils/notificationService";
import { sendCustomEmail } from "../../../../../utils/emailService";
import { emailButton, emailEyebrow, emailFinePrint, emailHeading, emailNote, emailParagraph, emailPill, emailSubtle, renderEmailLayout } from "../../../../../utils/emailLayout";
import type { SupportDeskNotifier } from "../../domain/ports/supportDeskPorts";
import type { SupportTicketRecord, SupportTicketStatus } from "../../domain";

const ADMIN_ROLES: AdminAccountRole[] = ["admin", "super_admin", "superadmin"];

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const excerpt = (body: string): string => {
  const flat = body.replace(/\s+/g, " ").trim();
  return flat.length > 140 ? `${flat.slice(0, 137)}…` : flat;
};

const emailEnabled = (): boolean =>
  process.env.SUPPORT_DESK_EMAIL_NOTIFICATIONS?.trim().toLowerCase() === "true";

const dxgInboxAddress = (): string | null => {
  const value = process.env.SUPPORT_DESK_NOTIFY_EMAIL?.trim();
  return value && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? value : null;
};

const frontendUrl = (): string =>
  (process.env.FRONTEND_URL || process.env.NEXT_PUBLIC_FRONTEND_URL || "").replace(/\/+$/, "");
// Production sets ADMIN_URL (deploy/aws/lib/app-stack.ts); ADMIN_FRONTEND_URL
// is the older name. Without either, agent links collapse to a bare path.
const adminUrl = (): string =>
  (process.env.ADMIN_FRONTEND_URL || process.env.ADMIN_URL || "").replace(/\/+$/, "");

const customerLink = (ticket: SupportTicketRecord): string => `${frontendUrl()}/support/${ticket.id}`;
const agentLink = (ticket: SupportTicketRecord): string => `${adminUrl()}/support/${ticket.id}`;

const label = (ticket: SupportTicketRecord): string => `#${ticket.ticketNumber} ${ticket.subject}`;

/**
 * How agents see a ticket in alerts. Ticket numbers are per organization, so the
 * customer's organization is named beside the number. Planners keep the plain label.
 */
const agentLabel = async (ticket: SupportTicketRecord): Promise<string> => {
  try {
    const organization = await Organization.findById(ticket.organizationId).select("name").lean();
    const name = typeof organization?.name === "string" ? organization.name.trim() : "";
    return name ? `${label(ticket)} (${name})` : label(ticket);
  } catch {
    return label(ticket);
  }
};

const STATUS_LABEL: Record<SupportTicketStatus, string> = {
  open: "open",
  waiting_on_customer: "waiting on you",
  resolved: "resolved",
  closed: "closed",
};

const bestEffort = async (work: () => Promise<unknown>, scope: string): Promise<void> => {
  try {
    await work();
  } catch (error) {
    console.error(`Support desk notification failed (${scope}):`, error instanceof Error ? error.message : error);
  }
};

const notifyAgents = async (
  ticket: SupportTicketRecord,
  title: string,
  message: string,
  dedupeSuffix: string,
): Promise<void> => {
  // RFPilot staff are the `admins` accounts. They sit outside the customer's organization,
  // so the ticket's organization must not narrow who is alerted.
  const agents = await Admin.find({
    role: { $in: ADMIN_ROLES },
    isBlocked: { $ne: true },
  })
    .select("_id")
    .lean();
  await Promise.all(
    agents.map((agent) =>
      bestEffort(
        () =>
          createNotification({
            userId: String(agent._id),
            type: "support_ticket",
            title,
            message,
            metadata: { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, audience: "agent" },
            dedupeKey: `support:${ticket.id}:${dedupeSuffix}:${String(agent._id)}`,
          }),
        "agent notification",
      ),
    ),
  );
};

/**
 * Alerts for a ticket go to its owner when it has one, so agents are not all
 * paged for every ticket; unowned tickets still reach every agent.
 */
const notifyOwnerOrAgents = async (
  ticket: SupportTicketRecord,
  title: string,
  message: string,
  dedupeSuffix: string,
): Promise<void> => {
  if (!ticket.assigneeUserId) {
    await notifyAgents(ticket, title, message, dedupeSuffix);
    return;
  }
  const assigneeUserId = ticket.assigneeUserId;
  await bestEffort(
    () =>
      createNotification({
        userId: assigneeUserId,
        type: "support_ticket",
        title,
        message,
        metadata: { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, audience: "agent" },
        dedupeKey: `support:${ticket.id}:${dedupeSuffix}:${assigneeUserId}`,
      }),
    "owner notification",
  );
};

type Tone = "brand" | "green" | "amber" | "neutral";
const STATUS_TONE: Record<SupportTicketStatus, Tone> = {
  open: "brand",
  waiting_on_customer: "amber",
  resolved: "green",
  closed: "neutral",
};

/** What an email shows beyond the plain-text lines: kept in one shape for every support email. */
type SupportEmailView = {
  ticket: SupportTicketRecord;
  heading: string;
  /** Plain-text paragraphs above the message. */
  intro?: string[];
  /** The message being passed on, with who wrote it. */
  quote?: { from: string; body: string };
  /** Status shown as a pill; defaults to the ticket's own status. */
  status?: SupportTicketStatus;
  button: string;
  finePrint?: string;
  helpUrl?: string;
};

const supportEmailHtml = (view: SupportEmailView, link: string): string => {
  const status = view.status ?? view.ticket.status;
  const statusLabel = STATUS_LABEL[status] ?? (typeof status === "string" ? status.replace(/_/g, " ") : "open");
  const intro = (view.intro ?? []).map((line) => emailParagraph(escapeHtml(line))).join("");
  const quote = view.quote
    ? emailNote(`<div style="margin:0 0 8px;color:#1f2937;font-size:14px;font-weight:700;">${escapeHtml(view.quote.from)}</div><div style="white-space:pre-wrap;">${escapeHtml(view.quote.body)}</div>`)
    : "";
  return renderEmailLayout({
    preheader: [view.heading, view.quote?.body ?? view.intro?.[0] ?? ""].filter(Boolean).join(": "),
    helpUrl: view.helpUrl,
    body: `
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 4px;"><tr>
        <td>${emailEyebrow(`Support ticket #${view.ticket.ticketNumber}`, "#6b7280")}</td>
        <td align="right" style="vertical-align:top;">${emailPill(escapeHtml(statusLabel.charAt(0).toUpperCase() + statusLabel.slice(1)), STATUS_TONE[status] ?? "neutral")}</td>
      </tr></table>
      ${emailHeading(escapeHtml(view.heading))}
      ${emailSubtle(`&ldquo;${escapeHtml(view.ticket.subject)}&rdquo;`)}
      ${intro}
      ${quote}
      <div style="margin:4px 0 0;">${emailButton(escapeHtml(view.button), escapeHtml(link))}</div>
      ${view.finePrint ? emailFinePrint(escapeHtml(view.finePrint)) : ""}`,
  });
};

const emailDxg = async (subject: string, lines: string[], link: string, view: Omit<SupportEmailView, "button">): Promise<void> => {
  const to = dxgInboxAddress();
  if (!to || !emailEnabled()) return;
  await bestEffort(
    () =>
      sendCustomEmail({
        to,
        subject,
        text: [...lines, link].join("\n"),
        html: supportEmailHtml({ ...view, button: "Open in the RFPilot admin" }, link),
      }),
    "dxg email",
  );
};

const emailRequester = async (
  email: string | null | undefined,
  subject: string,
  lines: string[],
  link: string,
  view: Omit<SupportEmailView, "button" | "helpUrl">,
): Promise<void> => {
  if (!email || !emailEnabled()) return;
  const front = frontendUrl();
  await bestEffort(
    () =>
      sendCustomEmail({
        to: email,
        subject,
        text: [...lines, link].join("\n"),
        html: supportEmailHtml({ ...view, button: "Open the ticket in RFPilot", helpUrl: front ? `${front}/help` : undefined }, link),
      }),
    "requester email",
  );
};

/**
 * Bell notifications are always attempted; email is opt-in per environment.
 * Nothing here can fail a ticket write: every delivery is best-effort.
 */
export const supportDeskNotifier: SupportDeskNotifier = {
  async ticketCreated({ ticket, requester, message }) {
    const who = requester?.name ?? "A customer";
    const named = await agentLabel(ticket);
    await notifyOwnerOrAgents(
      ticket,
      `New support ticket ${named}`,
      `${who}: ${excerpt(message.body)}`,
      `created:${message.id}`,
    );
    await emailDxg(
      `[RFPilot support] New ticket ${named}`,
      [`${who} opened a support ticket.`, excerpt(message.body)],
      agentLink(ticket),
      { ticket, heading: "New support ticket", intro: [`${who} opened a support ticket.`], quote: { from: who, body: excerpt(message.body) } },
    );
  },

  async customerReplied({ ticket, requester, message }) {
    const who = requester?.name ?? "The customer";
    const named = await agentLabel(ticket);
    await notifyOwnerOrAgents(
      ticket,
      `Reply on ${named}`,
      `${who}: ${excerpt(message.body)}`,
      `customer:${message.id}`,
    );
    await emailDxg(
      `[RFPilot support] Reply on ${named}`,
      [`${who} replied.`, excerpt(message.body)],
      agentLink(ticket),
      { ticket, heading: "New reply from the customer", quote: { from: who, body: excerpt(message.body) } },
    );
  },

  async agentReplied({ ticket, requester, message }) {
    // Planners hear from one "RFPilot support", never an individual agent.
    const who = "RFPilot support";
    await bestEffort(
      () =>
        createNotification({
          userId: ticket.requesterUserId,
          type: "support_ticket",
          title: `RFPilot support replied on ${label(ticket)}`,
          message: `${who}: ${excerpt(message.body)}`,
          metadata: { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, audience: "requester" },
          dedupeKey: `support:${ticket.id}:agent:${message.id}`,
        }),
      "requester notification",
    );
    await emailRequester(
      requester?.email,
      `RFPilot support replied on ${label(ticket)}`,
      [`${who} replied to your support ticket.`, excerpt(message.body)],
      customerLink(ticket),
      { ticket, heading: "We replied to your request", quote: { from: who, body: excerpt(message.body) }, finePrint: "If everything works now, you don't need to do anything." },
    );
  },

  async statusChanged({ ticket, requester, status, byAgent }) {
    if (!byAgent) {
      await notifyAgents(
        ticket,
        `${await agentLabel(ticket)} marked ${STATUS_LABEL[status]} by the customer`,
        `The customer marked this ticket ${STATUS_LABEL[status]}.`,
        `status:${status}:${ticket.updatedAt}`,
      );
      return;
    }
    await bestEffort(
      () =>
        createNotification({
          userId: ticket.requesterUserId,
          type: "support_ticket",
          title: `${label(ticket)} is now ${STATUS_LABEL[status]}`,
          message: `RFPilot support changed the status of your ticket to ${STATUS_LABEL[status]}.`,
          metadata: { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, audience: "requester" },
          dedupeKey: `support:${ticket.id}:status:${status}:${ticket.updatedAt}`,
        }),
      "requester status notification",
    );
    await emailRequester(
      requester?.email,
      `Your support ticket ${label(ticket)} is now ${STATUS_LABEL[status]}`,
      [`RFPilot support changed the status of your ticket to ${STATUS_LABEL[status]}.`],
      customerLink(ticket),
      { ticket, status, heading: `Your ticket is now ${STATUS_LABEL[status]}`, intro: [`RFPilot support changed the status of your ticket to ${STATUS_LABEL[status]}.`] },
    );
  },

  async ticketAssigned({ ticket, assigneeUserId, assignedBy }) {
    const named = await agentLabel(ticket);
    await bestEffort(
      () =>
        createNotification({
          userId: assigneeUserId,
          type: "support_ticket",
          title: `Assigned to you: ${named}`,
          message: assignedBy ? `${assignedBy} assigned this ticket to you.` : "This new ticket was assigned to you automatically.",
          metadata: { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, audience: "agent" },
          dedupeKey: `support:${ticket.id}:assigned:${assigneeUserId}:${ticket.updatedAt}`,
        }),
      "assignment notification",
    );
  },

  async ticketEscalated({ ticket, assignee, waitingMinutes }) {
    await notifyAgents(
      ticket,
      `Still waiting: ${await agentLabel(ticket)}`,
      `No reply for ${waitingMinutes} minutes${assignee ? ` (assigned to ${assignee.name})` : ""}. Can someone pick it up?`,
      `escalated:${ticket.lastCustomerMessageAt ?? ticket.updatedAt}`,
    );
  },

  async autoCloseReminder({ ticket, requester, message }) {
    await bestEffort(
      () =>
        createNotification({
          userId: ticket.requesterUserId,
          type: "support_ticket",
          title: `Still need help with ${label(ticket)}?`,
          message: excerpt(message.body),
          metadata: { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, audience: "requester" },
          dedupeKey: `support:${ticket.id}:close-reminder:${message.id}`,
        }),
      "close reminder notification",
    );
    await emailRequester(
      requester?.email,
      `Still need help with ${label(ticket)}?`,
      message.body.split(/\n\n+/),
      customerLink(ticket),
      { ticket, heading: "Still need help?", intro: message.body.split(/\n\n+/) },
    );
  },

  async autoResolved({ ticket, requester }) {
    await bestEffort(
      () =>
        createNotification({
          userId: ticket.requesterUserId,
          type: "support_ticket",
          title: `${label(ticket)} is now resolved`,
          message: "We marked this request as resolved after a week without a reply. Reply within 3 days if you still need help.",
          metadata: { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, audience: "requester" },
          dedupeKey: `support:${ticket.id}:auto-resolved:${ticket.updatedAt}`,
        }),
      "auto-resolve notification",
    );
    await emailRequester(
      requester?.email,
      `Your support request ${label(ticket)} is now resolved`,
      [
        "We marked this request as resolved after a week without a reply.",
        "If you still need help, reply to it within 3 days and it will reopen.",
      ],
      customerLink(ticket),
      {
        ticket,
        status: "resolved",
        heading: "We've marked your request resolved",
        intro: ["We marked this request as resolved after a week without a reply.", "If you still need help, reply to it within 3 days and it will reopen."],
      },
    );
  },
};
