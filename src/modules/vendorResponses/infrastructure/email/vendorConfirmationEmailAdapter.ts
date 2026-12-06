import { sendCustomEmail } from "../../../../../utils/emailService";
import VendorConfirmationDelivery from "../../../../../modal/vendorConfirmationDeliveryModel";
import type { VendorConfirmationSender } from "../../domain/ports/vendorSubmissionPorts";
import {
  EMAIL_COLOR,
  emailBadgeRow,
  emailDetails,
  emailFinePrint,
  emailHeading,
  emailParagraph,
  emailPill,
  emailSectionTitle,
  emailSteps,
  renderEmailLayout,
} from "../../../../../utils/emailLayout";

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const buildHtml = (input: {
  vendorName: string;
  submittedBy: string;
  proposalTitle: string;
  isUpdate: boolean;
  versionNumber: number;
  receivedAt: string;
  manifestChecksum: string;
  questionnaireVersion: number | null;
  grandTotalMinor: number | null;
  currency: string | null;
  currencyDecimalPrecision: number;
  fileCount: number;
}) => {
  const total = input.grandTotalMinor === null || !input.currency
    ? null
    : new Intl.NumberFormat("en-US", { style: "currency", currency: input.currency }).format(input.grandTotalMinor / (10 ** input.currencyDecimalPrecision));
  const rows: Array<[string, string]> = [
    ["Submitted by", escapeHtml(input.submittedBy)],
    ["For proposal", escapeHtml(input.proposalTitle)],
    ["Received", escapeHtml(input.receivedAt)],
    ...(total ? [["Calculated total", `<span style="font-size:18px;">${escapeHtml(total)}</span>`] as [string, string]] : []),
    ["Files received", String(input.fileCount)],
    ["Submission version", `${input.versionNumber}${input.questionnaireVersion === null ? "" : ` <span style="color:#6b7280;font-weight:400;">(questionnaire version ${input.questionnaireVersion})</span>`}`],
  ];
  return renderEmailLayout({
    preheader: `Your response for ${input.proposalTitle} was ${input.isUpdate ? "updated" : "received"}${total ? ` (${total})` : ""}. Keep this email as your receipt.`,
    accent: EMAIL_COLOR.green,
    footerNote: "This is an automated confirmation from RFPilot. Please do not reply to this email.",
    body: `
      ${emailBadgeRow({ text: "&#10003;", tone: "green" }, emailPill(input.isUpdate ? "Updated" : "Received", "green"))}
      ${emailHeading(`Response ${input.isUpdate ? "Updated" : "Submitted"} Successfully`)}
      ${emailParagraph(`Hi <strong style="color:${EMAIL_COLOR.ink};">${escapeHtml(input.vendorName)}</strong>, your proposal response for <strong style="color:${EMAIL_COLOR.ink};">&ldquo;${escapeHtml(input.proposalTitle)}&rdquo;</strong> has been ${input.isUpdate ? "updated" : "received"} successfully. Keep this email as your receipt.`)}
      ${emailDetails(rows)}
      ${emailSectionTitle("What happens next")}
      ${emailSteps([
        ["The planner reviews your response", "Responses are compared side by side once they come in."],
        ["You may get a question", "If the planner needs anything, they'll email you from RFPilot."],
        ["Need to change something?", "You can update your response at any time by revisiting the original link. Each update gets a new version number."],
      ])}
      ${emailFinePrint(`Manifest checksum: <span style="word-break:break-all;">${escapeHtml(input.manifestChecksum)}</span>`)}`,
  });
};

export const vendorConfirmationEmailAdapter: VendorConfirmationSender = {
  async send(input) {
    const action = input.isUpdate ? "updated" : "submitted";
    const attemptedAt = new Date();
    try {
      await sendCustomEmail({
        to: input.email,
        subject: `Your response has been ${action} — ${input.proposalTitle}`,
        html: buildHtml(input),
        text: `Hi ${input.vendorName},\n\nYour proposal response for "${input.proposalTitle}" has been ${action} successfully.\n\nSubmitted by: ${input.submittedBy}\nSubmission version: ${input.versionNumber}\n${input.questionnaireVersion === null ? "" : `Questionnaire version: ${input.questionnaireVersion}\n`}Received: ${input.receivedAt}\n${input.grandTotalMinor === null || !input.currency ? "" : `Calculated total: ${new Intl.NumberFormat("en-US", { style: "currency", currency: input.currency }).format(input.grandTotalMinor / (10 ** input.currencyDecimalPrecision))}\n`}Files received: ${input.fileCount}\nManifest checksum: ${input.manifestChecksum}\n\nThe event planner will review your response and reach out if they are interested.\n\nRFPilot`,
      });
    } catch (error) {
      console.error(
        `[VendorConfirmation] Failed to send confirmation to ${input.email}:`,
        error,
      );
      await VendorConfirmationDelivery.findOneAndUpdate(
        { versionId: input.versionId },
        {
          $setOnInsert: {
            organizationId: input.organizationId,
            proposalId: input.proposalId,
            submissionId: input.submissionId,
            versionId: input.versionId,
          },
          $set: {
            status: "failed",
            attemptedAt,
            acceptedAt: null,
            safeErrorCode: "CONFIRMATION_SEND_FAILED",
          },
        },
        { upsert: true },
      ).catch(() => undefined);
      return {
        status: "failed",
        attemptedAt: attemptedAt.toISOString(),
        acceptedAt: null,
      };
    }

    const acceptedAt = new Date();
    await VendorConfirmationDelivery.findOneAndUpdate(
      { versionId: input.versionId },
      {
        $setOnInsert: {
          organizationId: input.organizationId,
          proposalId: input.proposalId,
          submissionId: input.submissionId,
          versionId: input.versionId,
        },
        $set: {
          status: "accepted",
          attemptedAt,
          acceptedAt,
          safeErrorCode: null,
        },
      },
      { upsert: true },
    ).catch((error) => {
      console.error(
        `[VendorConfirmation] Delivery was accepted but its status could not be recorded for version ${input.versionId}:`,
        error,
      );
    });
    return {
      status: "accepted",
      attemptedAt: attemptedAt.toISOString(),
      acceptedAt: acceptedAt.toISOString(),
    };
  },
};
