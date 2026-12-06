import type {
  CampaignEmailDeliveryPort,
  CampaignRecipient,
  EmailCampaignSendingRepository,
} from "../domain/ports/emailCampaignSendingPorts";
import {
  EMAIL_COLOR,
  emailButton,
  emailButtons,
  emailEyebrow,
  emailFinePrint,
  emailHeading,
  emailNote,
  emailQuote,
  emailSectionTitle,
  emailSteps,
  emailSubtle,
  renderEmailLayout,
} from "../../../../utils/emailLayout";

const EMAIL_REGEX = /^\S+@\S+\.\S+$/;
const slug = (value: string) =>
  value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
const escapeHtml = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
const cleanMessage = (message: string) =>
  message
    .split("\n")
    .filter((line) => !/proposal link\s*:/i.test(line))
    .join("\n")
    .trim();
const normalizeRecipients = (value: unknown) => {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value
        .map((item) =>
          typeof item === "string" ? item.trim().toLowerCase() : "",
        )
        .filter((email) => EMAIL_REGEX.test(email)),
    ),
  ];
};
const trimBase = (value: string) => value.replace(/\/+$/, "");

const emailHtml = (input: {
  title: string;
  message: string;
  proposalUrl: string;
  openUrl: string;
  clickUrl: string;
  reference: string;
  vendorClickUrl: string;
  vendorUrl: string;
}) =>
  renderEmailLayout({
    preheader: `You've received a proposal for ${input.title}. Review it and send your response through RFPilot.`,
    footerNote: "You're receiving this because an event planner invited you to respond on RFPilot.",
    body: `
      ${emailEyebrow("New proposal for you")}
      ${emailHeading(escapeHtml(input.title))}
      ${emailSubtle(`You have received a proposal from RFPilot &nbsp;·&nbsp; Reference ${escapeHtml(input.reference)}`)}
      ${emailQuote(input.message)}
      ${emailSectionTitle("How to respond")}
      ${emailSteps([
        ["Review the proposal", "The event details, rooms, schedule and what the planner needs from you."],
        ["Submit your response", "Answer the questions, add your pricing and attach files. You can update it later from the same link."],
      ])}
      ${emailButtons([emailButton("View Proposal", input.clickUrl), emailButton("Submit Your Proposal", input.vendorClickUrl, "secondary")])}
      ${emailFinePrint(`If the button does not work, copy this link: <a href="${input.proposalUrl}" style="color:${EMAIL_COLOR.brandDark};word-break:break-all;">${input.proposalUrl}</a><br>To send your response, copy this link: <a href="${input.vendorUrl}" style="color:${EMAIL_COLOR.brandDark};word-break:break-all;">${input.vendorUrl}</a><br>These links are personal to you, so please don't forward this email.`)}
      <img src="${input.openUrl}" alt="" width="1" height="1" style="display:block;opacity:0;border:0;" />`,
  });

/**
 * A question to one vendor about a response they already sent. Unlike the
 * invitation, it carries no "View Proposal" or "Submit Your Proposal" buttons
 * and no access links — the vendor simply replies to the sender.
 */
const questionEmailHtml = (input: { title: string; message: string; reference: string; openUrl: string }) =>
  renderEmailLayout({
    preheader: `The planner has a question about your response to ${input.title}.`,
    footerNote: "You're receiving this because you responded to a proposal on RFPilot.",
    body: `
      ${emailEyebrow("A question for you")}
      <div style="margin:0 0 6px;color:${EMAIL_COLOR.muted};font-size:14px;">A question about your response to</div>
      ${emailHeading(escapeHtml(input.title))}
      ${emailSubtle(`Reference ${escapeHtml(input.reference)}`)}
      ${emailQuote(input.message)}
      ${emailNote(`<strong style="color:${EMAIL_COLOR.ink};">Reply to this email to answer.</strong> Your reply goes straight to the planner.`)}
      <img src="${input.openUrl}" alt="" width="1" height="1" style="display:block;opacity:0;border:0;" />`,
  });

export const createSendOwnedEmailCampaign = (dependencies: {
  repository: EmailCampaignSendingRepository;
  delivery: CampaignEmailDeliveryPort;
  frontendBaseUrl: string;
  apiBaseUrl: string;
  trackingId: () => string;
  grants?: {
    issue(input: { resourceId: string; purpose: "proposal:view" | "vendor:submit"; recipient?: string }): Promise<{ token: string }>;
  };
  now?: () => Date;
}) => async (input: {
  ownerUserId: string;
  proposalId?: string;
  recipientEmails: unknown;
  subject?: string;
  message?: string;
  /** "invitation" (default) sends the proposal with response links; "question" is a plain email to a vendor who already responded. */
  kind?: "invitation" | "question";
}) => {
  if (!input.proposalId) return { kind: "proposal_id_required" as const };
  const isQuestion = input.kind === "question";
  const emails = normalizeRecipients(input.recipientEmails);
  if (!emails.length) return { kind: "recipients_required" as const };
  const proposal = await dependencies.repository.findOwnedProposal({
    proposalId: input.proposalId,
    ownerUserId: input.ownerUserId,
  });
  if (!proposal) return { kind: "proposal_not_found" as const };
  const proposalSlug = `${slug(proposal.proposalTitle) || "proposal"}-${
    proposal.proposalId
  }`;
  const frontend = trimBase(dependencies.frontendBaseUrl);
  const api = trimBase(dependencies.apiBaseUrl);
  const proposalBaseUrl = `${frontend}/proposal-view/${proposalSlug}?source=email`;
  const vendorBaseUrl = `${frontend}/vendor-response/${proposalSlug}?source=email`;
  const subject =
    input.subject?.trim() ||
    (isQuestion
      ? `A question about your response to ${proposal.proposalTitle}`
      : `Proposal for ${proposal.proposalTitle} - RFPilot`);
  const defaultMessage = `Hi,\n\nPlease review the proposal and let us know your feedback.\n\nBest regards,\nRFPilot Team`;
  const message = cleanMessage(input.message?.trim() || defaultMessage);
  const reference = `#${proposal.proposalId.slice(-8).toUpperCase()}`;
  const recipients: CampaignRecipient[] = emails.map((email) => ({
    email,
    trackingId: dependencies.trackingId(),
    status: "failed",
  }));
  const { campaignId } = await dependencies.repository.createCampaign({
    ownerUserId: input.ownerUserId,
    proposalId: proposal.proposalId,
    proposalTitle: proposal.proposalTitle,
    proposalSlug,
    subject,
    message,
    recipients,
  });
  let sentCount = 0;
  for (const recipient of recipients) {
    try {
      if (isQuestion) {
        const openUrl = `${api}/api/emails/open/${recipient.trackingId}`;
        await dependencies.delivery.send({
          to: recipient.email,
          subject,
          html: questionEmailHtml({ title: proposal.proposalTitle, message, reference, openUrl }),
          text: message,
        });
        recipient.status = "sent";
        recipient.sentAt = (dependencies.now ?? (() => new Date()))();
        delete recipient.errorMessage;
        sentCount += 1;
        continue;
      }
      const [proposalGrant, vendorGrant] = dependencies.grants ? await Promise.all([
        dependencies.grants.issue({ resourceId: proposal.proposalId, purpose: "proposal:view", recipient: recipient.email }),
        dependencies.grants.issue({ resourceId: proposal.proposalId, purpose: "vendor:submit", recipient: recipient.email }),
      ]) : [null, null];
      const proposalUrl = proposalGrant ? `${proposalBaseUrl}&accessGrant=${encodeURIComponent(proposalGrant.token)}` : proposalBaseUrl;
      const vendorUrl = vendorGrant ? `${vendorBaseUrl}&accessGrant=${encodeURIComponent(vendorGrant.token)}` : vendorBaseUrl;
      const openUrl = `${api}/api/emails/open/${recipient.trackingId}`;
      const clickUrl = `${api}/api/emails/click/${recipient.trackingId}?redirect=${encodeURIComponent(proposalUrl)}`;
      const vendorClickUrl = `${api}/api/emails/vendor-click/${recipient.trackingId}?redirect=${encodeURIComponent(vendorUrl)}`;
      await dependencies.delivery.send({
        to: recipient.email,
        subject,
        html: emailHtml({
          title: proposal.proposalTitle,
          message,
          proposalUrl,
          openUrl,
          clickUrl,
          reference,
          vendorClickUrl,
          vendorUrl,
        }),
        text: `${message}\n\nView proposal: ${proposalUrl}\n\nGive feedback: ${vendorUrl}`,
      });
      recipient.status = "sent";
      recipient.sentAt = (dependencies.now ?? (() => new Date()))();
      delete recipient.errorMessage;
      sentCount += 1;
    } catch (error) {
      recipient.status = "failed";
      recipient.errorMessage =
        error instanceof Error ? error.message : "Unknown send error";
    }
  }
  const campaign = await dependencies.repository.finalizeCampaign({
    campaignId,
    ownerUserId: input.ownerUserId,
    recipients,
    sentCount,
  });
  const failedRecipients = recipients
    .filter((recipient) => recipient.status === "failed")
    .map((recipient) => ({
      email: recipient.email,
      errorMessage: recipient.errorMessage || "Unknown send error",
    }));
  return {
    kind: sentCount === 0 ? ("all_failed" as const) : ("processed" as const),
    campaign,
    sentCount,
    failedCount: recipients.length - sentCount,
    failedRecipients,
    totalRecipients: recipients.length,
  };
};
