import { Router, type Request } from "express";
import { billingController } from "../controller/billingController";
import { authenticate, authorize, type AuthRequest } from "../middleware/auth";
import { securityRateLimit } from "../middleware/securityRateLimit";

// Mounted at /api/v1. Subscriptions phase 5c: one customer organization's Usage and billing tab for
// RFPilot staff. A read, recorded in the staff organization before anything is read; it reads the
// billing summary, six months of usage and, when Stripe is set up, the latest invoices. Staff
// organization routes are reads apart from block and reactivate (owner decision 2026-11-24).
const router = Router();
const staffOnly = authorize("admin", "super_admin", "superadmin");
const organizationBillingReads = securityRateLimit({
  name: "organization-billing-read",
  limit: 120,
  windowMs: 15 * 60_000,
  identity: (req: Request) => (req as AuthRequest).user?.userId || req.ip || "unknown",
});
router.get("/admin/organizations/:organizationId/billing", authenticate, staffOnly, organizationBillingReads, billingController.organization);

export default router;
