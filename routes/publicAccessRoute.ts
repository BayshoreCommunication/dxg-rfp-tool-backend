import { Router } from "express";
import { issuePublicAccess, revokePublicAccess } from "../controller/publicAccessController";
import { authenticate, authorizeAction } from "../middleware/auth";
import { requirePlanFeatureUnless } from "../src/modules/entitlements/http/planGate";
const router = Router();
// A vendor link asks a vendor for a response, a plan feature. A view link is open on every plan.
const vendorLinksNeedVendorResponses = requirePlanFeatureUnless(
  (req) => req.body?.purpose !== "vendor:submit",
  "vendorResponses",
);
router.post("/", authenticate, authorizeAction("proposal:publish"), vendorLinksNeedVendorResponses, issuePublicAccess);
router.delete("/:id", authenticate, authorizeAction("proposal:publish"), revokePublicAccess);
export default router;
