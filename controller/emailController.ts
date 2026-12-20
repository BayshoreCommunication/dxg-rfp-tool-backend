import { respondIfProposalAccessDenied } from "../src/modules/identity/application/proposalAccess";
import type { Request, Response } from "express";
import mongoose from "mongoose";
import type { AuthRequest } from "../middleware/auth";
import {
  deleteOwnedEmailCampaignById,
  deleteOwnedEmailCampaignsByProposal,
  getOwnedEmailStats,
  listOwnedEmailCampaigns,
  sendOwnedEmailCampaign,
  trackEmailOpen,
  trackProposalClick,
  trackVendorResponseClick,
} from "../src/modules/email/composition";

const firstUrlFromEnv = (value: string): string =>
  value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)[0] || value.trim();

const getFrontendBaseUrl = (): string =>
  firstUrlFromEnv(process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/+$/, "");

export const sendProposalEmailCampaign = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      res.status(401).json({ success: false, message: "Unauthorized" });
      return;
    }

    const { proposalId, recipientEmails, subject, message, kind } = req.body as {
      proposalId?: string;
      recipientEmails?: unknown;
      subject?: string;
      message?: string;
      kind?: unknown;
    };

    const result = await sendOwnedEmailCampaign({
      ownerUserId: userId,
      proposalId,
      recipientEmails,
      subject,
      message,
      kind: kind === "question" ? "question" : "invitation",
    });
    if (result.kind === "proposal_id_required") {
      res.status(400).json({
        success: false,
        message: "Proposal id is required.",
      });
      return;
    }
    if (result.kind === "recipients_required") {
      res.status(400).json({
        success: false,
        message: "At least one valid recipient email is required.",
      });
      return;
    }
    if (result.kind === "proposal_not_found") {
      res.status(404).json({
        success: false,
        message: "Proposal not found.",
      });
      return;
    }
    if (result.kind === "all_failed") {
      res.status(502).json({
        success: false,
        message:
          "Email campaign created, but delivery failed for all recipients. Check SMTP configuration.",
        data: result.campaign,
        sentCount: result.sentCount,
        failedCount: result.failedCount,
        failedRecipients: result.failedRecipients,
      });
      return;
    }

    const partialDeliveryNote =
      result.failedCount > 0
        ? ` Partial delivery: ${result.failedCount} failed.`
        : "";

    res.status(201).json({
      success: true,
      message: `Email campaign processed. ${result.sentCount}/${result.totalRecipients} emails sent.${partialDeliveryNote}`,
      data: result.campaign,
      sentCount: result.sentCount,
      failedCount: result.failedCount,
      failedRecipients: result.failedRecipients,
    });
  } catch (error) {
    if (respondIfProposalAccessDenied(res, error)) return;
    console.error("Send proposal email campaign error:", error);
    res.status(500).json({
      success: false,
      message: "Error sending proposal emails",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
};

export const getEmailCampaigns = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      res.status(401).json({ success: false, message: "Unauthorized" });
      return;
    }

    const { proposalId, page, limit } = req.query;
    const result = await listOwnedEmailCampaigns({
      ownerUserId: userId,
      query: {
        proposalId: typeof proposalId === "string" ? proposalId : undefined,
        page: typeof page === "string" ? page : undefined,
        limit: typeof limit === "string" ? limit : undefined,
      },
    });

    res.status(200).json({
      success: true,
      message: "Email campaigns fetched successfully",
      data: result.campaigns,
      pagination: result.pagination,
    });
  } catch (error) {
    if (respondIfProposalAccessDenied(res, error)) return;
    console.error("Get email campaigns error:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching email campaigns",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
};

export const deleteEmailCampaignsByProposal = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      res.status(401).json({ success: false, message: "Unauthorized" });
      return;
    }

    const { proposalId } = req.params;
    if (!proposalId || !mongoose.isValidObjectId(proposalId)) {
      res.status(400).json({
        success: false,
        message: "Valid proposal id is required.",
      });
      return;
    }

    const result = await deleteOwnedEmailCampaignsByProposal({
      ownerUserId: userId,
      proposalId,
    });

    if (result.kind === "not_found") {
      res.status(404).json({
        success: false,
        message: "No email campaign found for this proposal.",
      });
      return;
    }

    res.status(200).json({
      success: true,
      message: `Deleted ${result.deletedCount} email campaign(s).`,
      deletedCount: result.deletedCount,
    });
  } catch (error) {
    if (respondIfProposalAccessDenied(res, error)) return;
    console.error("Delete email campaigns error:", error);
    res.status(500).json({
      success: false,
      message: "Error deleting email campaigns",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
};

export const deleteEmailCampaignById = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      res.status(401).json({ success: false, message: "Unauthorized" });
      return;
    }

    const { campaignId } = req.params;
    if (!campaignId || !mongoose.isValidObjectId(campaignId)) {
      res.status(400).json({
        success: false,
        message: "Valid campaign id is required.",
      });
      return;
    }

    const result = await deleteOwnedEmailCampaignById({
      campaignId,
      ownerUserId: userId,
    });

    if (result.kind === "not_found") {
      res.status(404).json({
        success: false,
        message: "Email campaign not found.",
      });
      return;
    }

    res.status(200).json({
      success: true,
      message: "Email campaign deleted successfully.",
      data: { campaignId: result.campaignId },
    });
  } catch (error) {
    if (respondIfProposalAccessDenied(res, error)) return;
    console.error("Delete email campaign by id error:", error);
    res.status(500).json({
      success: false,
      message: "Error deleting email campaign",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
};

export const getEmailStats = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      res.status(401).json({ success: false, message: "Unauthorized" });
      return;
    }
    if (!mongoose.isValidObjectId(userId)) {
      res.status(400).json({ success: false, message: "Invalid user id." });
      return;
    }

    const { proposalId } = req.query;
    if (proposalId && typeof proposalId === "string") {
      if (!mongoose.isValidObjectId(proposalId)) {
        res.status(400).json({
          success: false,
          message: "Invalid proposal id.",
        });
        return;
      }
    }
    const data = await getOwnedEmailStats({
      ownerUserId: userId,
      proposalId: typeof proposalId === "string" ? proposalId : undefined,
    });

    res.status(200).json({
      success: true,
      message: "Email stats fetched successfully",
      data,
    });
  } catch (error) {
    if (respondIfProposalAccessDenied(res, error)) return;
    console.error("Get email stats error:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching email stats",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
};

export const markEmailOpened = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const { trackingId } = req.params;
    if (!trackingId) {
      res.status(400).end();
      return;
    }

    await trackEmailOpen(trackingId);

    const transparentGif = Buffer.from(
      "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
      "base64",
    );

    res.setHeader("Content-Type", "image/gif");
    res.setHeader("Content-Length", transparentGif.length);
    res.setHeader(
      "Cache-Control",
      "no-store, no-cache, must-revalidate, private",
    );
    res.status(200).send(transparentGif);
  } catch (error) {
    if (respondIfProposalAccessDenied(res, error)) return;
    console.error("Mark email opened error:", error);
    res.status(200).end();
  }
};

export const markEmailClicked = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const { trackingId } = req.params;
    const redirectParam =
      typeof req.query.redirect === "string" ? req.query.redirect : "";

    const redirectUrl = await trackProposalClick({
      trackingId,
      fallbackRedirect: redirectParam,
    });

    res.redirect(302, redirectUrl);
  } catch (error) {
    if (respondIfProposalAccessDenied(res, error)) return;
    console.error("Mark email clicked error:", error);
    res.redirect(302, getFrontendBaseUrl());
  }
};

export const markVendorResponseClicked = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const { trackingId } = req.params;
    const redirectParam =
      typeof req.query.redirect === "string" ? req.query.redirect : "";

    const redirectUrl = await trackVendorResponseClick({
      trackingId,
      fallbackRedirect: redirectParam,
    });

    res.redirect(302, redirectUrl);
  } catch (error) {
    if (respondIfProposalAccessDenied(res, error)) return;
    console.error("Mark vendor response clicked error:", error);
    res.redirect(302, getFrontendBaseUrl());
  }
};
