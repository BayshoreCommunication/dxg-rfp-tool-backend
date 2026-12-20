import type { NextFunction, Request, Response } from "express";
import type { ConsumedPublicGrantRecord } from "../src/modules/publicAccess/application/managePublicAccess";
import type { PublicGrantPurpose } from "../src/modules/publicAccess/domain/publicGrant";
import { publicAccess } from "../src/modules/publicAccess/composition";
import type { AuthRequest } from "./auth";
import { hashPublicGrant } from "../src/modules/publicAccess/application/managePublicAccess";
import { mongoPublicAccessRepository } from "../src/modules/publicAccess/infrastructure/mongoPublicAccessRepository";
import { createRequireVendorPortalOpen } from "../src/modules/entitlements/http/planGate";
import { loadOrganizationPlanState } from "../src/modules/entitlements/infrastructure/mongoOrganizationEntitlements";

type PublicGrantRequirementOptions = {
  allowAlternateVendorContact?: boolean;
  allowRecipientlessVendorRead?: boolean;
};

export interface PublicGrantRequest extends Request {
  publicGrant?: ConsumedPublicGrantRecord;
}

/** The access-grant token a public request carries (query, body or header), or "". */
export const publicGrantTokenOf = (req: Request): string =>
  typeof req.query.accessGrant === "string" ? req.query.accessGrant
    : typeof req.body?.accessGrant === "string" ? req.body.accessGrant
    : typeof req.headers["x-rfpilot-access-grant"] === "string" ? req.headers["x-rfpilot-access-grant"] : "";

/** The proposal a public request names, the same way for the grant check and the portal gate. */
const publicGrantResourceOf = (req: Request): unknown => req.params.id || req.body?.proposalId || req.query.proposalId;

/* Vendor responses are a plan feature, so a vendor link of an organization without it is closed,
   links already sent included, and reopens on an upgrade (DECISIONS 2026-12-01). Goes right before
   requirePublicGrant on every route a vendor:submit grant opens. */
export const vendorPortalOpen = createRequireVendorPortalOpen(loadOrganizationPlanState, async (req) => {
  const token = publicGrantTokenOf(req);
  const resourceId = publicGrantResourceOf(req);
  if (!token || typeof resourceId !== "string") return null;
  return (await mongoPublicAccessRepository.liveVendorLinkOrganizationOf?.(hashPublicGrant(token), resourceId, new Date())) ?? null;
});

export const requirePublicGrant = (
  purpose: PublicGrantPurpose | readonly PublicGrantPurpose[],
  options: PublicGrantRequirementOptions = {},
) => async (req: Request, res: Response, next: NextFunction) => {
  if ((req as AuthRequest).user) return next();
  // Fail closed: enforcement is the default. Disabling requires an explicit
  // opt-out, and never in production.
  if (process.env.PUBLIC_GRANTS_ENFORCED === "false" && process.env.NODE_ENV !== "production") return next();
  const token = publicGrantTokenOf(req);
  const resourceId = publicGrantResourceOf(req);
  if (!token || typeof resourceId !== "string") {
    res.status(401).json({ success: false, message: "A valid access grant is required" }); return;
  }
  const purposes = Array.isArray(purpose) ? purpose : [purpose];
  const recipient = typeof req.query.email === "string" ? req.query.email
    : typeof req.body?.email === "string" ? req.body.email : undefined;
  let grant = null;
  for (const candidate of purposes) {
    grant = await publicAccess.validateAndConsume({
      token,
      purpose: candidate,
      resourceId,
      recipient,
      // A vendor invite may render the read-only proposal before the vendor
      // enters an email. Response routes may explicitly accept a separate
      // confirmation/contact mailbox while retaining token scope and expiry.
      allowRecipientlessVendorProposalRead:
        Array.isArray(purpose) || options.allowRecipientlessVendorRead === true,
      allowAlternateVendorContact: options.allowAlternateVendorContact === true,
    });
    if (grant) break;
  }
  if (!grant) { res.status(403).json({ success: false, message: "Access grant is invalid, expired, revoked, or exhausted" }); return; }
  (req as PublicGrantRequest).publicGrant = grant;
  next();
};
