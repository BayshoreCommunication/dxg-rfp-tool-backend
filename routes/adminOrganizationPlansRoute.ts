import { Router } from "express";
import type { Request, RequestHandler } from "express";
import { authenticate, authorize, type AuthRequest } from "../middleware/auth";
import { securityRateLimit } from "../middleware/securityRateLimit";
import { adminOrganizationPlansController as controller } from "../controller/adminOrganizationPlansController";

// ORG-603, mounted at /api/v1. RFPilot staff (admin-app accounts) view every customer
// organization's plan and RFP usage and change the plan. No customer role passes this guard,
// and the service also requires an `admins` account, so a member holding a staff role is refused.
const router = Router();

const staff = [authenticate, authorize("admin", "super_admin", "superadmin")];
const planWrites = securityRateLimit({
  name: "organization-plan-write",
  limit: 120,
  windowMs: 15 * 60_000,
  identity: (req: Request) => (req as AuthRequest).user?.userId || req.ip || "unknown",
});

const accountReads = securityRateLimit({
  name: "organization-account-read",
  limit: 300,
  windowMs: 15 * 60_000,
  identity: (req: Request) => (req as AuthRequest).user?.userId || req.ip || "unknown",
});

// Phase 5b: the list reads each row's billing summary, and the near/over-limit filter reads up to
// 1,000 of them per request, so both are rate limited per staff account.
const listReads = securityRateLimit({
  name: "organization-plan-list-read",
  limit: 300,
  windowMs: 15 * 60_000,
  identity: (req: Request) => (req as AuthRequest).user?.userId || req.ip || "unknown",
});
const usageScans = securityRateLimit({
  name: "organization-usage-scan",
  limit: 30,
  windowMs: 15 * 60_000,
  identity: (req: Request) => (req as AuthRequest).user?.userId || req.ip || "unknown",
});
const usageScanLimit: RequestHandler = (req, res, next) =>
  typeof req.query.usage === "string" && req.query.usage ? usageScans(req, res, next) : next();

router.get("/admin/organization-plans", ...staff, listReads, usageScanLimit, controller.list);
router.get("/admin/organization-plans/:organizationId", ...staff, controller.get);
// Body: { plan: "free_trial" | "full_access", note?: string }
router.put("/admin/organization-plans/:organizationId", ...staff, planWrites, controller.change);

// Account-level facts about one organization (counts, settings, the Owner as account contact).
// The member list and customer content are read from routes/adminOrganizationContentRoute.ts.
router.get("/admin/organizations/:organizationId", ...staff, accountReads, controller.account);

export default router;
