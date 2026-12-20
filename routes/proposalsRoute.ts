import type { NextFunction, Request, Response} from "express";
import { Router } from "express";
import mongoose from "mongoose";
import {
  copyProposal,
  createProposal,
  deleteProposal,
  getAllProposals,
  getProposalById,
  getProposalFileUrl,
  getProposalByIdPublic,
  incrementProposalViews,
  incrementProposalViewsPublic,
  permanentlyDeleteProposal,
  restoreProposal,
  updateProposal,
  updateProposalMeta,
  updateProposalStatus,
  uploadProposalFiles,
} from "../controller/proposalsController";
import { clearProposalAward, getProposalStatusHistory, markProposalAwarded } from "../controller/proposalLifecycleController";
import { authenticate, createAuthenticate, authorizeAction, type AuthRequest } from "../middleware/auth";
import { generateProposalUploadTicket, verifyProposalUploadTicket } from "../config/jwt";
import { uploadProposalDocs } from "../middleware/upload";
import { requirePublicGrant, vendorPortalOpen } from "../middleware/publicAccess";
import { grantAndIpIdentity, securityRateLimit } from "../middleware/securityRateLimit";

const router = Router();
const publicProposalLimit = securityRateLimit({ name: "proposal-public", limit: 120, windowMs: 15 * 60_000, identity: grantAndIpIdentity });

// Dashboard reads arrive from a server-side frontend and can therefore share
// one egress IP. They are already authenticated and authorized, so they must
// not consume the public grant/IP bucket used to protect shared proposal links.
const rateLimitPublicProposal = (req: Request, res: Response, next: NextFunction): void => {
  if ((req as AuthRequest).user) {
    next();
    return;
  }
  publicProposalLimit(req, res, next);
};

const validateProposalId = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const { id } = req.params;

  if (!mongoose.isValidObjectId(id)) {
    res.status(400).json({
      success: false,
      message: "Invalid proposal id",
    });
    return;
  }

  next();
};

// Attaches req.user when a valid Bearer token is present, always calls next()
const optionalAuth = (req: Request, _res: Response, next: NextFunction) => {
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith("Bearer ")) {
    void authenticate(req as AuthRequest, _res, next);
    return;
  }
  next();
};

/* Protected static routes — must come BEFORE /:id wildcard */
router.get("/", authenticate, authorizeAction("proposal:read"), getAllProposals);
router.post("/", authenticate, authorizeAction("proposal:write"), createProposal);
// Support documents are private objects; this issues the short-lived link.
router.get("/file-url", authenticate, authorizeAction("proposal:read"), getProposalFileUrl);
router.post("/upload-files", authenticate, authorizeAction("proposal:write"), uploadProposalDocs, uploadProposalFiles);
// File bytes bypass the frontend's Server Action/serverless body limits. The
// ticket is issued server-to-server and is useless on other API routes.
router.post("/upload-ticket", authenticate, authorizeAction("proposal:write"), (req: AuthRequest, res: Response) => {
  res.json({ success: true, data: generateProposalUploadTicket(req.user!) });
});
router.post("/upload-files/direct", createAuthenticate(verifyProposalUploadTicket), authorizeAction("proposal:write"), uploadProposalDocs, uploadProposalFiles);

/* Routes accessible with or without auth — different controller per case */
// vendorPortalOpen closes the proposal read a vendor link opens when the organization's plan has no
// vendor responses; view links and signed-in members pass through.
router.get("/:id", validateProposalId, optionalAuth, rateLimitPublicProposal, vendorPortalOpen, requirePublicGrant(["proposal:view", "vendor:submit"]), (req: Request, res: Response) => {
  if ((req as AuthRequest).user) return getProposalById(req as AuthRequest, res);
  return getProposalByIdPublic(req, res);
});

router.patch("/:id/views", validateProposalId, optionalAuth, rateLimitPublicProposal, requirePublicGrant("proposal:view"), (req: Request, res: Response) => {
  if ((req as AuthRequest).user) return incrementProposalViews(req as AuthRequest, res);
  return incrementProposalViewsPublic(req, res);
});

/* Protected routes (require auth) */
router.post("/:id/copy", authenticate, authorizeAction("proposal:write"), validateProposalId, copyProposal);
router.put("/:id", authenticate, authorizeAction("proposal:write"), validateProposalId, updateProposal);
router.patch("/:id/status", authenticate, authorizeAction("proposal:publish"), validateProposalId, updateProposalStatus);
router.post("/:id/award", authenticate, authorizeAction("proposal:publish"), validateProposalId, markProposalAwarded);
router.delete("/:id/award", authenticate, authorizeAction("proposal:publish"), validateProposalId, clearProposalAward);
router.get("/:id/status-history", authenticate, authorizeAction("proposal:read"), validateProposalId, getProposalStatusHistory);
router.patch("/:id/meta", authenticate, authorizeAction("proposal:write"), validateProposalId, updateProposalMeta);
router.patch("/:id/restore", authenticate, authorizeAction("proposal:write"), validateProposalId, restoreProposal);
router.delete("/:id/permanent", authenticate, authorizeAction("proposal:write"), validateProposalId, permanentlyDeleteProposal);
router.delete("/:id", authenticate, authorizeAction("proposal:write"), validateProposalId, deleteProposal);

export default router;
