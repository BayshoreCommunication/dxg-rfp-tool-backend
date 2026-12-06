import { createNotification } from "../../../utils/notificationService";
import { sendTransactionalEmail } from "../../../utils/emailService";
import { emailButton, emailDetails, emailEyebrow, emailFinePrint, emailHeading, emailParagraph, renderEmailLayout } from "../../../utils/emailLayout";
import { mongoSecurityAuditWriter } from "../auth/infrastructure/audit/mongoSecurityAuditWriter";
import { invitations } from "../invitations/composition";
import { organizationBlockGate } from "../organizationBlock/organizationBlockGate";
import { createAccessRequestService, type Notifier } from "./accessRequests";

const escapeHtml = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const dashboardUrl = (path: string) => `${(process.env.FRONTEND_URL || "http://localhost:3000").trim().replace(/\/+$/, "")}${path}`;

const shell = (input: { preheader: string; eyebrow: string; heading: string; body: string }) =>
  renderEmailLayout({
    preheader: input.preheader,
    helpUrl: dashboardUrl("/help"),
    body: `${emailEyebrow(input.eyebrow)}${emailHeading(input.heading)}${input.body}`,
  });

const notifier: Notifier = {
  async requestCreated(input) {
    const reviewUrl = dashboardUrl("/settings/users");
    const who = `${input.name} (${input.email})`;
    // Bell notifications now; the emails go in the background so SMTP never slows signup.
    await Promise.allSettled(input.recipients.map((recipient) =>
      createNotification({
        userId: recipient.userId,
        type: "access_request",
        title: "New access request",
        message: `${who} asked to join ${input.organizationName}.`,
        metadata: { accessRequestId: input.requestId, organizationId: input.organizationId, link: "/settings/users" },
        dedupeKey: `access-request:${input.requestId}:${recipient.userId}`,
      })));
    void Promise.allSettled(input.recipients.map((recipient) =>
      sendTransactionalEmail({
        to: recipient.email,
        subject: `${input.name} asked to join ${input.organizationName} on RFPilot`,
        text: `${who} signed up with an email address on your company's domain and asked to join ${input.organizationName}. Approve or deny the request in Users: ${reviewUrl}`,
        html: shell({
          preheader: `${who} asked to join ${input.organizationName}. Approve or deny it in Users.`,
          eyebrow: "Access request",
          heading: `${escapeHtml(input.name)} wants to join ${escapeHtml(input.organizationName)}`,
          body: `
            ${emailParagraph(`They signed up with an email address on your company's domain. Nobody joins until an admin approves the request.`)}
            ${emailDetails([["Name", escapeHtml(input.name)], ["Email", escapeHtml(input.email)], ["Organization", escapeHtml(input.organizationName)]])}
            <div style="margin:26px 0 0;">${emailButton("Review the request", escapeHtml(reviewUrl))}</div>
            ${emailFinePrint("You're getting this because you can approve new members of your organization.")}`,
        }),
      })));
  },
  async requestDenied(input) {
    const signUpUrl = dashboardUrl("/sign-up");
    await sendTransactionalEmail({
      to: input.email,
      subject: `Your request to join ${input.organizationName} on RFPilot`,
      text: `Hi ${input.name}, your request to join ${input.organizationName} on RFPilot wasn't approved. You can still create your own organization: ${signUpUrl}`,
      html: shell({
        preheader: `Your request to join ${input.organizationName} on RFPilot wasn't approved.`,
        eyebrow: "Access request",
        heading: "Your request wasn't approved",
        body: `
          ${emailParagraph(`Hi ${escapeHtml(input.name)}, an admin of <strong style="color:#1f2937;">${escapeHtml(input.organizationName)}</strong> didn't approve your request to join them on RFPilot.`)}
          ${emailParagraph("If you think this is a mistake, contact your organization's admin. You can also start your own organization on RFPilot.")}
          <div style="margin:8px 0 0;">${emailButton("Create your own organization", escapeHtml(signUpUrl), "secondary")}</div>`,
      }),
    });
  },
};

export const accessRequests = createAccessRequestService({
  invitations: invitations.service,
  notifier,
  // organization-block: a request for a blocked organization waits as pending; nothing is sent into it.
  organizationBlocked: (organizationId) => organizationBlockGate.isBlocked(organizationId),
  audit: (input) => mongoSecurityAuditWriter.append({
    organizationId: input.organizationId,
    actorUserId: input.actorUserId,
    action: input.action,
    targetType: "access_request",
    targetId: input.targetId,
    decision: "allowed",
    reason: input.reason,
    correlationId: input.correlationId,
    metadata: input.metadata,
  }),
});
