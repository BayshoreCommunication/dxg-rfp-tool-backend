import { Router } from "express";
import mongoose from "mongoose";
import type { Request, Response, NextFunction } from "express";
import {
  configureVendorResponseRollout,
  deleteSelectedVendorResponses,
  deleteVendorResponse,
  getVendorResponseReceipt,
  getVendorResponses,
  getVendorResponseProposals,
  getVendorResponseById,
  getVendorSubmissionDetail,
  exportVendorSubmissionVersion,
  markVendorResponseRead,
  recordVendorResponseOnBehalf,
  getVendorResponseWorkspace,
  publishVendorQuestionnaire,
  abandonVendorResponseDraft,
  createVendorResponseDraft,
  createVendorResponseRevisionDraft,
  finalizeVendorResponseDraft,
  getVendorResponseDraft,
  retireVendorResponseDraftDocument,
  saveVendorResponseDraft,
  uploadVendorResponseDraftDocuments,
} from "../controller/vendorResponseController";
import { authenticate, authorizeAction, type AuthRequest } from "../middleware/auth";
import { uploadVendorDocs } from "../middleware/upload";
import { publicGrantTokenOf, requirePublicGrant } from "../middleware/publicAccess";
import { createRequireVendorPortalOpen, requirePlanFeature } from "../src/modules/entitlements/http/planGate";
import { loadOrganizationPlanState } from "../src/modules/entitlements/infrastructure/mongoOrganizationEntitlements";
import { hashPublicGrant } from "../src/modules/publicAccess/application/managePublicAccess";
import { mongoPublicAccessRepository } from "../src/modules/publicAccess/infrastructure/mongoPublicAccessRepository";
import {
  grantAndIpIdentity,
  securityRateLimit,
} from "../middleware/securityRateLimit";

const router = Router();
// Vendor responses are a plan feature (see the protected routes below), so a vendor link of an
// organization without it is closed, links already sent included, and reopens on an upgrade.
const vendorPortalOpen = createRequireVendorPortalOpen(
  loadOrganizationPlanState,
  async (token) => (await mongoPublicAccessRepository.organizationOf?.(hashPublicGrant(token))) ?? null,
  publicGrantTokenOf,
);
const publicGrantLimit = securityRateLimit({
  name: "vendor-public",
  limit: 300,
  windowMs: 15 * 60_000,
  identity: grantAndIpIdentity,
});
// Autosave fires ~850ms after every typing pause, so a vendor filling the form
// can send hundreds of saves in a session. Give it its own, larger bucket so it
// neither trips nor starves loads, uploads and the final submit.
const draftSaveLimit = securityRateLimit({
  name: "vendor-draft-save",
  limit: 1200,
  windowMs: 15 * 60_000,
  identity: grantAndIpIdentity,
});

// The invite token remains bound to this proposal and operation. The vendor's
// response contact may be a different mailbox from the invitation recipient.
const alternateVendorContact = { allowAlternateVendorContact: true } as const;
const plannerWriteLimit = securityRateLimit({
  name: "vendor-response-write",
  limit: 60,
  windowMs: 15 * 60_000,
  // Runs after authenticate, so the planner — not a shared office IP — is the
  // subject of the limit.
  identity: (req: Request) => (req as AuthRequest).user?.userId || req.ip || "unknown",
});

const receiveVendorDocuments = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  uploadVendorDocs(req, res, (err: unknown) => {
    if (err) {
      const msg =
        err instanceof Error && err.message.includes("File too large")
          ? "One or more files exceed the 10 MB size limit."
          : err instanceof Error
            ? err.message
            : "File upload error.";
      res.status(400).json({ success: false, message: msg });
      return;
    }
    next();
  });
};

const validateResponseId = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ success: false, message: "Invalid response id" });
    return;
  }
  next();
};

/* Public routes — no authentication required */
router.get(
  "/workspace",
  publicGrantLimit,
  vendorPortalOpen,
  requirePublicGrant("vendor:submit", { allowRecipientlessVendorRead: true }),
  getVendorResponseWorkspace,
);
router.get(
  "/receipt/:versionId",
  publicGrantLimit,
  vendorPortalOpen,
  requirePublicGrant("vendor:submit", alternateVendorContact),
  getVendorResponseReceipt,
);
router.post(
  "/drafts",
  publicGrantLimit,
  vendorPortalOpen,
  requirePublicGrant("vendor:submit", alternateVendorContact),
  createVendorResponseDraft,
);
router.get(
  "/drafts/:draftId",
  publicGrantLimit,
  vendorPortalOpen,
  requirePublicGrant("vendor:submit", alternateVendorContact),
  getVendorResponseDraft,
);
router.patch(
  "/drafts/:draftId",
  draftSaveLimit,
  vendorPortalOpen,
  requirePublicGrant("vendor:submit", alternateVendorContact),
  saveVendorResponseDraft,
);
router.post(
  "/drafts/:draftId/finalize",
  publicGrantLimit,
  vendorPortalOpen,
  requirePublicGrant("vendor:submit", alternateVendorContact),
  finalizeVendorResponseDraft,
);
/* Grant validation runs before multipart processing so unauthorized callers
   cannot stream draft files onto local disk. proposalId and the grant must be
   supplied in the query string or request headers for this endpoint. */
router.post(
  "/drafts/:draftId/documents",
  publicGrantLimit,
  vendorPortalOpen,
  requirePublicGrant("vendor:submit", alternateVendorContact),
  receiveVendorDocuments,
  uploadVendorResponseDraftDocuments,
);
router.delete(
  "/drafts/:draftId/documents/:documentId",
  publicGrantLimit,
  vendorPortalOpen,
  requirePublicGrant("vendor:submit", alternateVendorContact),
  retireVendorResponseDraftDocument,
);
router.delete(
  "/drafts/:draftId",
  publicGrantLimit,
  vendorPortalOpen,
  requirePublicGrant("vendor:submit", alternateVendorContact),
  abandonVendorResponseDraft,
);
router.post(
  "/:submissionId/revision-drafts",
  publicGrantLimit,
  vendorPortalOpen,
  requirePublicGrant("vendor:submit", alternateVendorContact),
  createVendorResponseRevisionDraft,
);
/* Protected routes — planner dashboard */
/* Vendor responses are a plan feature (ORG-601, narrowed by the 2026-12-01 decision): reading and
   exporting received responses, and every way of asking a vendor for one (publishing the
   questionnaire, the rollout switch, recording a response on a vendor's behalf), need it. The
   vendor routes above are closed by vendorPortalOpen for the same organizations. Deleting stays
   open: it returns no response content, and an organization may always remove data it holds. */
const responsesPlan = requirePlanFeature("vendorResponses");
/* Authentication runs before the upload middleware so an anonymous caller can
   never stream files onto disk. */
router.post(
  "/questionnaires/publish",
  authenticate,
  authorizeAction("vendor-response:write"),
  responsesPlan,
  plannerWriteLimit,
  publishVendorQuestionnaire,
);
router.patch(
  "/questionnaires/capability",
  authenticate,
  authorizeAction("vendor-response:write"),
  responsesPlan,
  plannerWriteLimit,
  configureVendorResponseRollout,
);
router.post(
  "/manual",
  authenticate,
  authorizeAction("vendor-response:write"),
  responsesPlan,
  plannerWriteLimit,
  receiveVendorDocuments,
  recordVendorResponseOnBehalf,
);
router.get(
  "/",
  authenticate,
  authorizeAction("vendor-response:read"),
  responsesPlan,
  getVendorResponses,
);
router.delete(
  "/",
  authenticate,
  authorizeAction("vendor-response:write"),
  plannerWriteLimit,
  deleteSelectedVendorResponses,
);
router.get(
  "/proposals",
  authenticate,
  authorizeAction("vendor-response:read"),
  responsesPlan,
  getVendorResponseProposals,
);
router.get(
  "/:id/submission-detail",
  authenticate,
  authorizeAction("vendor-response:read"),
  responsesPlan,
  validateResponseId,
  getVendorSubmissionDetail,
);
router.get(
  "/:id/submission-export",
  authenticate,
  authorizeAction("vendor-response:read"),
  responsesPlan,
  validateResponseId,
  exportVendorSubmissionVersion,
);
router.get(
  "/:id",
  authenticate,
  authorizeAction("vendor-response:read"),
  responsesPlan,
  validateResponseId,
  getVendorResponseById,
);
router.patch(
  "/:id/read",
  authenticate,
  authorizeAction("vendor-response:read"),
  responsesPlan,
  validateResponseId,
  markVendorResponseRead,
);
router.delete(
  "/:id",
  authenticate,
  authorizeAction("vendor-response:write"),
  plannerWriteLimit,
  validateResponseId,
  deleteVendorResponse,
);

export default router;
