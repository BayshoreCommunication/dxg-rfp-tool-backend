import { Router, type Request, type Response } from "express";
import { authenticate, authorizeAction, type AuthRequest } from "../middleware/auth";
import { securityRateLimit } from "../middleware/securityRateLimit";
import { UsageMeteringError } from "../src/modules/usageMetering/domain";
import { createOrganizationUsageReport, type OrganizationUsageReport } from "../src/modules/usageMetering/organizationUsageReport";
import { organizationUsageSource } from "../src/modules/usageMetering/organizationUsageSource";

// Subscriptions phase 4b (D4). Mounted at /api/organization. The Owner and Admins read their own
// organization's usage: AI credits by member, feature and month, proposals created by member, and
// RFPilot's corrections. Query: months (1-12, default 6, ending this month). The service checks
// usage:read again.
type Report = (member: { organizationId: string; roles: readonly string[] }, query: { months?: unknown }) => Promise<OrganizationUsageReport>;

export const createOrganizationUsageRouter = (report: Report = createOrganizationUsageReport({ source: organizationUsageSource })) => {
  const router = Router();
  const reads = securityRateLimit({
    name: "organization-usage-page",
    limit: 120,
    windowMs: 15 * 60_000,
    identity: (req: Request) => (req as AuthRequest).user?.userId || req.ip || "unknown",
  });
  router.get("/usage", authenticate, authorizeAction("usage:read"), reads, async (req: AuthRequest, res: Response) => {
    try {
      const user = req.user;
      if (!user?.userId || !user.organizationId) throw new UsageMeteringError("AUTHENTICATION_REQUIRED", "Authentication required.", 401);
      const data = await report({ organizationId: user.organizationId, roles: user.roles ?? [] }, { months: req.query.months });
      res.status(200).json({ success: true, data });
    } catch (error) {
      if (error instanceof UsageMeteringError) {
        res.status(error.status).json({ success: false, code: error.code, message: error.message });
        return;
      }
      console.error("Organization usage page error:", error instanceof Error ? error.name : "unknown");
      res.status(500).json({ success: false, code: "USAGE_INTERNAL_ERROR", message: "Usage could not be read." });
    }
  });
  return router;
};

export default createOrganizationUsageRouter();
