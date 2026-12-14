import { Router } from "express";
import {
  deleteEmailCampaignById,
  deleteEmailCampaignsByProposal,
  getEmailCampaigns,
  getEmailStats,
  markEmailClicked,
  markEmailOpened,
  markVendorResponseClicked,
  sendProposalEmailCampaign,
} from "../controller/emailController";
import { authenticate } from "../middleware/auth";
import { requirePlanFeatureUnless } from "../src/modules/entitlements/http/planGate";

const router = Router();

// Public tracking endpoints
router.get("/open/:trackingId", markEmailOpened);
router.get("/click/:trackingId", markEmailClicked);
router.get("/vendor-click/:trackingId", markVendorResponseClicked);

// Protected endpoints
/* A vendor invitation carries the vendor-response link, so it needs the vendor responses plan
   feature. A question email to the client carries no vendor link and is open on every plan. */
const invitationsNeedVendorResponses = requirePlanFeatureUnless(
  (req) => req.body?.kind === "question",
  "vendorResponses",
  // Phase 2c: switchable, report_only until staff turn it on.
  "sendToVendors",
);
router.post("/send", authenticate, invitationsNeedVendorResponses, sendProposalEmailCampaign);
router.get("/", authenticate, getEmailCampaigns);
router.get("/stats", authenticate, getEmailStats);
router.delete("/proposal/:proposalId", authenticate, deleteEmailCampaignsByProposal);
router.delete("/:campaignId", authenticate, deleteEmailCampaignById);

export default router;
