import type { InvitationEmail } from "../domain/ports";
import {
  EMAIL_COLOR,
  emailBadgeRow,
  emailButton,
  emailDetails,
  emailFinePrint,
  emailHeading,
  emailParagraph,
  emailPill,
  renderEmailLayout,
} from "../../../../utils/emailLayout";

const ROLE_LABELS: Record<InvitationEmail["role"], string> = {
  organization_admin: "Admin",
  team_manager: "Team Manager",
  planner: "Planner",
  viewer: "Viewer",
};

// What each role can do, in a few words beside the role name.
const ROLE_HINTS: Record<InvitationEmail["role"], string> = {
  organization_admin: "Manages people and settings",
  team_manager: "Leads a team's proposals",
  planner: "Creates and sends proposals",
  viewer: "Can view shared proposals",
};

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] as string);

// Names come from people (an organization or user name), so they're escaped and, in the subject
// and plain text, kept to one short line so a crafted name can't add headers or fake content.
const oneLine = (value: string, max = 120): string => value.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, max);

const formatDate = (date: Date): string =>
  date.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

export type RenderedInvitationEmail = { subject: string; html: string; text: string };

export const renderInvitationEmail = (email: InvitationEmail): RenderedInvitationEmail => {
  const organization = oneLine(email.organizationName);
  const inviter = email.inviterName ? oneLine(email.inviterName, 80) : null;
  const role = ROLE_LABELS[email.role];
  const team = email.teamName ? oneLine(email.teamName, 80) : null;
  const expires = formatDate(email.expiresAt);
  const reminder = email.kind === "reminder";

  const subject = reminder
    ? `Reminder: your invitation to join ${organization} on RFPilot expires tomorrow`
    : inviter
      ? `${inviter} invited you to join ${organization} on RFPilot`
      : `You're invited to join ${organization} on RFPilot`;

  const who = inviter ? `${inviter} invited you` : "You've been invited";
  const lead = `${who} to join ${organization} on RFPilot as a ${role}${team ? ` in the ${team} team` : ""}.`;
  const replaced = email.kind === "invite" ? "" : "This link replaces any earlier invitation link we sent you.";

  const text = [
    reminder ? "Your RFPilot invitation expires tomorrow." : "",
    lead,
    "",
    `Accept the invitation: ${email.acceptUrl}`,
    "",
    `The link works once and expires on ${expires}.`,
    replaced,
    "If you weren't expecting this, you can ignore this email.",
  ].filter((line, index, lines) => line !== "" || (index > 0 && lines[index - 1] !== "")).join("\n").trim();

  const url = escapeHtml(email.acceptUrl);
  const initials = (inviter ?? organization)
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0]!.toUpperCase())
    .join("");
  const rows: Array<[string, string]> = [
    ["Organization", escapeHtml(organization)],
    ["Your role", `${escapeHtml(role)}&nbsp; ${emailPill(ROLE_HINTS[email.role])}`],
    ...(team ? [["Team", escapeHtml(team)] as [string, string]] : []),
    [reminder ? "Expires" : "Invite expires", escapeHtml(expires)],
  ];
  const html = renderEmailLayout({
    preheader: reminder
      ? `Your invitation to ${organization} expires tomorrow. Accept it before ${expires}.`
      : `${who} to ${organization} on RFPilot. The link works once and expires on ${expires}.`,
    accent: reminder ? EMAIL_COLOR.amber : undefined,
    body: `
      ${reminder ? `<div style="margin:0 0 16px;">${emailPill("Expires tomorrow", "amber")}</div>` : ""}
      ${inviter ? emailBadgeRow({ text: escapeHtml(initials), size: 48 }, `<div style="color:#1f2937;font-size:15px;font-weight:700;">${escapeHtml(inviter)}</div><div style="color:#6b7280;font-size:13px;">invited you to ${escapeHtml(organization)}</div>`) : ""}
      ${emailHeading(reminder ? "Your invitation expires tomorrow" : `Join ${escapeHtml(organization)} on RFPilot`)}
      ${emailParagraph(`${escapeHtml(lead)} RFPilot is where your team builds event proposals, sends them to vendors and compares the responses in one place.`)}
      ${emailDetails(rows)}
      <div style="margin:26px 0 8px;">${emailButton("Accept invitation", url)}</div>
      ${emailFinePrint(`The link works once and expires on ${escapeHtml(expires)}.${replaced ? ` ${escapeHtml(replaced)}` : ""}<br>If the button doesn't work, paste this link into your browser:<br><span style="color:#0069a0;word-break:break-all;">${url}</span><br>If you weren't expecting this, you can ignore this email.`)}`,
  });
  return { subject, html, text };
};
