import { randomUUID } from "node:crypto";
import { Router, type Request, type Response } from "express";
import { authenticate, authorize, type AuthRequest } from "../middleware/auth";
import { securityRateLimit } from "../middleware/securityRateLimit";
import type { PlanStaff } from "../src/modules/entitlements/application/manageOrganizationPlans";
import { organizationUsage as defaultUsage, type createOrganizationUsage } from "../src/modules/usageMetering/application";
import { UsageMeteringError } from "../src/modules/usageMetering/domain";

// Mounted at /api/v1. RFPilot staff read one customer organization's AI usage (credits, runs,
// tokens and provider cost by feature, member and month, recorded monthly totals, credits held now
// and active seats). Query: from, to as YYYY-MM-DD, inclusive; both default to the current month.
// Read-only: staff organization routes are reads apart from block and reactivate (owner decision
// 2026-11-24), so staff credit adjustments have no route until the owner approves one.
const staffFrom = (req: AuthRequest): PlanStaff => {
  const user = req.user;
  if (!user?.userId || !user.organizationId) throw new UsageMeteringError("AUTHENTICATION_REQUIRED", "Authentication required.", 401);
  return {
    adminId: user.userId,
    organizationId: user.organizationId,
    role: user.role,
    accountType: user.accountType,
    correlationId: (req as AuthRequest & { correlationId?: string }).correlationId ?? randomUUID(),
  };
};

export const createAdminUsageRouter = (usage: ReturnType<typeof createOrganizationUsage> = defaultUsage) => {
  const router = Router();
  const reads = securityRateLimit({
    name: "organization-usage-read",
    limit: 300,
    windowMs: 15 * 60_000,
    identity: (req: Request) => (req as AuthRequest).user?.userId || req.ip || "unknown",
  });
  router.get(
    "/admin/organizations/:organizationId/usage",
    authenticate,
    authorize("admin", "super_admin", "superadmin"),
    reads,
    async (req: AuthRequest, res: Response) => {
      try {
        const data = await usage.get(staffFrom(req), req.params.organizationId, { from: req.query.from, to: req.query.to });
        res.status(200).json({ success: true, data });
      } catch (error) {
        if (error instanceof UsageMeteringError) {
          res.status(error.status).json({ success: false, code: error.code, message: error.message });
          return;
        }
        console.error("Organization usage error:", error instanceof Error ? error.message : error);
        res.status(500).json({ success: false, code: "USAGE_INTERNAL_ERROR", message: "Usage could not be read." });
      }
    },
  );
  return router;
};

export default createAdminUsageRouter();
