import { Router } from "express";
import { billingController } from "../controller/billingController";
import type { Request } from "express";
import { authenticate, authorize, type AuthRequest } from "../middleware/auth";
import { securityRateLimit } from "../middleware/securityRateLimit";
import { adminPlanCatalogController as controller } from "../controller/adminPlanCatalogController";

// Subscriptions phase 2b, mounted at /api/v1. RFPilot staff (admin-app accounts) manage the
// platform plan catalog and usage rates. These are platform records, not one organization's, so
// they are not under /admin/organizations/:organizationId and its read-only rule (2026-11-24).
// No customer role passes this guard, and the service also requires an `admins` account.
const router = Router();

const staffOnly = authorize("admin", "super_admin", "superadmin");
const catalogWrites = securityRateLimit({
  name: "plan-catalog-write",
  limit: 60,
  windowMs: 15 * 60_000,
  identity: (req: Request) => (req as AuthRequest).user?.userId || req.ip || "unknown",
});

router.get("/admin/plan-catalog", authenticate, staffOnly, controller.read);
router.get("/admin/plan-catalog/history", authenticate, staffOnly, controller.history);
router.post("/admin/plan-catalog/plans", authenticate, staffOnly, catalogWrites, controller.createPlan);
router.patch("/admin/plan-catalog/plans/:planKey", authenticate, staffOnly, catalogWrites, controller.updatePlan);
router.put("/admin/plan-catalog/plans/:planKey/draft", authenticate, staffOnly, catalogWrites, controller.saveDraft);
router.post("/admin/plan-catalog/plans/:planKey/draft/discard", authenticate, staffOnly, catalogWrites, controller.discardDraft);
router.get("/admin/plan-catalog/plans/:planKey/draft/preview", authenticate, staffOnly, controller.preview);
router.post("/admin/plan-catalog/plans/:planKey/publish", authenticate, staffOnly, catalogWrites, controller.publish);
router.post("/admin/plan-catalog/plans/:planKey/move-organizations", authenticate, staffOnly, catalogWrites, controller.moveOrganizations);
router.post("/admin/plan-catalog/credit-rules", authenticate, staffOnly, catalogWrites, controller.addCreditRule);
router.post("/admin/plan-catalog/model-prices", authenticate, staffOnly, catalogWrites, controller.addModelPrice);
router.put("/admin/plan-catalog/enforcement/:gate", authenticate, staffOnly, catalogWrites, controller.setEnforcement);
// Subscriptions phase 3a: create the Stripe prices of a published version.
router.post("/admin/plan-catalog/plans/:planKey/versions/:version/stripe-prices", authenticate, staffOnly, catalogWrites, billingController.createStripePrices);
// Subscriptions phase 3b (D7): days an organization keeps its plan after a failed payment.
router.get("/admin/plan-catalog/billing/grace-days", authenticate, staffOnly, billingController.graceDays);
// Phase 5a: platform-wide billing figures (organizations by plan, MRR and ARR at list price, this
// month's plan changes, failed payments). Reads every organization's plan state: rate limited.
const overviewReads = securityRateLimit({
  name: "billing-overview-read",
  limit: 120,
  windowMs: 15 * 60_000,
  identity: (req: Request) => (req as AuthRequest).user?.userId || req.ip || "unknown",
});
router.get("/admin/billing/overview", authenticate, staffOnly, overviewReads, billingController.overview);
// Phase 5e: billing alerts (usage spikes, AI cost above revenue, stuck webhooks, reconciliation
// changes). Reads every organization's usage under its own tenant: a tighter limit.
const alertReads = securityRateLimit({
  name: "billing-alerts-read",
  limit: 30,
  windowMs: 15 * 60_000,
  identity: (req: Request) => (req as AuthRequest).user?.userId || req.ip || "unknown",
});
router.get("/admin/billing/alerts", authenticate, staffOnly, alertReads, billingController.alerts);
// Phase 5f: platform AI cost (tokens and provider cost by day, model and feature). Reads every
// organization's attempts under its own tenant: the same tighter limit as the alerts.
const aiCostReads = securityRateLimit({
  name: "platform-ai-cost-read",
  limit: 30,
  windowMs: 15 * 60_000,
  identity: (req: Request) => (req as AuthRequest).user?.userId || req.ip || "unknown",
});
router.get("/admin/ai-cost", authenticate, staffOnly, aiCostReads, billingController.aiCost);
router.put("/admin/plan-catalog/billing/grace-days", authenticate, staffOnly, catalogWrites, billingController.setGraceDays);

export default router;
