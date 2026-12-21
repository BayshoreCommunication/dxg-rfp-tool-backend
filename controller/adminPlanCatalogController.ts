import { randomUUID } from "node:crypto";
import type { Response } from "express";
import type { AuthRequest } from "../middleware/auth";
import type { PlanStaff } from "../src/modules/entitlements/application/manageOrganizationPlans";
import type { PlanCatalogManagement } from "../src/modules/entitlements/application/managePlanCatalog";
import { CatalogEditError } from "../src/modules/entitlements/domain/planCatalogEdits";
import { planCatalogManagement as defaultManagement } from "../src/modules/entitlements/composition";

// Subscriptions phase 2b: the plan catalog editor for RFPilot staff (admin app).

// Role and account type come from the stored account (set by authenticate), never the token.
const staffFrom = (req: AuthRequest): PlanStaff => {
  const user = req.user;
  if (!user?.userId || !user.organizationId) throw new CatalogEditError("AUTHENTICATION_REQUIRED", "Authentication required.", 401);
  return {
    adminId: user.userId,
    organizationId: user.organizationId,
    role: user.role,
    accountType: user.accountType,
    correlationId: (req as AuthRequest & { correlationId?: string }).correlationId ?? randomUUID(),
  };
};

const body = (req: AuthRequest): Record<string, unknown> =>
  typeof req.body === "object" && req.body !== null ? (req.body as Record<string, unknown>) : {};

const fail = (res: Response, error: unknown): void => {
  if (error instanceof CatalogEditError) {
    res.status(error.status).json({ success: false, code: error.code, message: error.message });
    return;
  }
  console.error("Plan catalog error:", error instanceof Error ? error.message : "unknown");
  res.status(500).json({ success: false, code: "PLAN_CATALOG_INTERNAL_ERROR", message: "The plan catalog request could not be completed." });
};

export const createAdminPlanCatalogController = (management: PlanCatalogManagement = defaultManagement) => {
  const handle = (run: (req: AuthRequest) => Promise<unknown>) => async (req: AuthRequest, res: Response) => {
    try {
      res.status(200).json({ success: true, data: await run(req) });
    } catch (error) {
      fail(res, error);
    }
  };
  const key = (req: AuthRequest) => String(req.params.planKey ?? "");
  return {
    read: handle((req) => management.read(staffFrom(req))),
    history: handle((req) => management.history(staffFrom(req), req.query.limit)),
    createPlan: handle((req) => management.createPlan(staffFrom(req), body(req))),
    updatePlan: handle((req) => management.updatePlan(staffFrom(req), key(req), body(req))),
    saveDraft: handle((req) => management.saveDraft(staffFrom(req), key(req), body(req))),
    discardDraft: handle((req) => management.discardDraft(staffFrom(req), key(req), body(req))),
    preview: handle((req) => management.preview(staffFrom(req), key(req))),
    publish: handle((req) => management.publish(staffFrom(req), key(req), body(req))),
    moveOrganizations: handle((req) => management.moveOrganizations(staffFrom(req), key(req), body(req))),
    addCreditRule: handle((req) => management.addCreditRule(staffFrom(req), body(req))),
    addModelPrice: handle((req) => management.addModelPrice(staffFrom(req), body(req))),
    setEnforcement: handle((req) => management.setEnforcement(staffFrom(req), String(req.params.gate), body(req))),
  };
};

export const adminPlanCatalogController = createAdminPlanCatalogController();
