import type { NextFunction, Request, Response } from "express";
import {
  PlanFeatureLockedError,
  PlanLimitReachedError,
  entitlementsOf,
  hasFeature,
  planIdOf,
  planOf,
  type OrganizationPlanState,
  type PlanFeature,
} from "../domain/plans";
import { builtInCatalog, type PlanCatalog } from "../domain/planCatalog";
import { featureModeOf, isEnforcementGate, type EnforcementGate, type LimitEvent } from "../domain/limits";
import { recordPlanLimitEvents as recordEvents } from "../infrastructure/postgresPlanLimitEvents";
import { loadOrganizationPlanState } from "../infrastructure/mongoOrganizationEntitlements";
import { planCatalog } from "../infrastructure/postgresPlanCatalog";

// Every route file that gates a feature imports this module, so a malformed plan setting stops
// the API at startup instead of failing requests later. The plan catalog loads on the first plan
// check, not here: importing a module must not open a database connection.
builtInCatalog();

type AuthenticatedRequest = Request & { user?: { organizationId?: string; id?: string; _id?: unknown } };

// What a feature check records (rfpilot.plan_limit_events). Only the switchable features have a
// row; the features enforced before 2c refuse as they always did, with nothing recorded.
const featureEvent = (
  organizationId: string,
  organization: OrganizationPlanState,
  catalog: PlanCatalog,
  feature: PlanFeature,
  enforced: boolean,
  req: Request,
): LimitEvent => {
  const user = (req as AuthenticatedRequest).user;
  return {
    organizationMongoId: organizationId,
    gate: feature as EnforcementGate,
    enforced,
    planKey: planIdOf(organization, catalog),
    planVersion: planOf(organization, catalog).version,
    used: null,
    allowed: null,
    period: null,
    memberUserMongoId: user?.id ?? (user?._id ? String(user._id) : null),
  };
};
const recordable = (events: LimitEvent[]) => events.filter((event) => isEnforcementGate(event.gate));
const recordPlanLimitEvents = (events: LimitEvent[]) => recordEvents(recordable(events));
type LoadPlanState = (organizationId: string) => Promise<OrganizationPlanState | null>;

// Both API generations read this body: older routes use success/message, /api/v1 uses title/status.
const planErrorBody = (error: PlanLimitReachedError | PlanFeatureLockedError) => ({
  success: false,
  code: error.code,
  status: error.status,
  title: error.message,
  message: error.message,
  plan: error.plan,
  ...(error instanceof PlanLimitReachedError
    ? { limit: error.limit, created: error.created, limitKey: error.limitKey, used: error.created, allowed: error.limit, period: error.period }
    : { feature: error.feature }),
});

/** Answers a plan refusal thrown by a use case. Returns false for any other error. */
export const respondIfPlanError = (res: Response, error: unknown): boolean => {
  if (!(error instanceof PlanLimitReachedError) && !(error instanceof PlanFeatureLockedError)) return false;
  res.status(error.status).json(planErrorBody(error));
  return true;
};

/* Route gate for one or more plan features (all are required). It goes after authenticate and
   reads the plan of the session's organization on every request, so a plan change applies at
   once and nothing in the request (path, query or body) can name another organization. The answer depends only on the caller's
   own organization, so a locked route says the same thing for a foreign id and a missing one. */
export const createRequirePlanFeature = (load: LoadPlanState) =>
  (...features: PlanFeature[]) => {
    const gate = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      const organizationId = (req as AuthenticatedRequest).user?.organizationId;
      if (!organizationId) {
        res.status(401).json({ success: false, message: "Authentication required" });
        return;
      }
      try {
        const organization = await load(organizationId);
        if (!organization) {
          res.status(403).json({ success: false, message: "Organization is inactive or unavailable" });
          return;
        }
        const catalog = await planCatalog();
        const missing = features.filter((feature) => !hasFeature(organization, feature, catalog));
        // A feature enforced before phase 2c, or one whose switch is on enforce, refuses. A
        // switchable feature in report_only lets the request through and records the refusal it
        // would have made.
        const locked = missing.find((feature) => featureModeOf(catalog.enforcement, feature) !== "report_only");
        if (locked) {
          await recordPlanLimitEvents([featureEvent(organizationId, organization, catalog, locked, true, req)]);
          respondIfPlanError(res, new PlanFeatureLockedError(planIdOf(organization, catalog), locked));
          return;
        }
        if (missing.length) await recordPlanLimitEvents(missing.map((feature) => featureEvent(organizationId, organization, catalog, feature, false, req)));
        next();
      } catch (error) {
        next(error);
      }
    };
    // Lets tests/plan-entitlements.test.js check which routes carry the gate.
    return Object.assign(gate, { planFeatures: features });
  };

export const requirePlanFeature = createRequirePlanFeature(loadOrganizationPlanState);

/* The route gate for a route where only some requests use the feature: `skip` answers true for a
   request that does not (a question email to the client, as against a vendor invitation). */
export const createRequirePlanFeatureUnless = (load: LoadPlanState) =>
  (skip: (req: Request) => boolean, ...features: PlanFeature[]) => {
    const inner = createRequirePlanFeature(load)(...features);
    const gate = (req: Request, res: Response, next: NextFunction) =>
      skip(req) ? next() : inner(req, res, next);
    return Object.assign(gate, { planFeatures: features });
  };

export const requirePlanFeatureUnless = createRequirePlanFeatureUnless(loadOrganizationPlanState);

// What a vendor sees on a link whose organization's plan has no vendor responses. It names no
// plan: the vendor is not the customer, and the planner sees the plan message instead.
export const VENDOR_RESPONSES_CLOSED_BODY = {
  success: false,
  code: "VENDOR_RESPONSES_CLOSED",
  status: 403,
  title: "This proposal isn't accepting vendor responses right now.",
  message: "This proposal isn't accepting vendor responses right now.",
} as const;

/* Gate for the vendor portal (the vendor's workspace, drafts, uploads, submit, receipts and
   revisions, and the proposal read a vendor link opens). It runs BEFORE the grant check so a
   closed link spends no use. `liveVendorLinkOrganization` answers the organization of a live
   vendor:submit link only, read without using it; every other token (view link, revoked, expired,
   used up, unknown) gets null and passes through, so the grant check answers it exactly as before
   and a dead link reveals nothing about the plan. A signed-in caller passes through too: the grant
   check doesn't apply to them, and their own routes carry the planner gates. The plan is read on
   every request, so the portal reopens the moment the organization's plan includes vendor
   responses. */
export const createRequireVendorPortalOpen = (
  load: LoadPlanState,
  liveVendorLinkOrganization: (req: Request) => Promise<string | null>,
) => {
  const gate = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if ((req as AuthenticatedRequest).user) return next();
      const organizationId = await liveVendorLinkOrganization(req);
      if (!organizationId) return next();
      const organization = await load(organizationId);
      // An inactive organization is the grant check's and the block gate's to answer.
      if (organization && !hasFeature(organization, "vendorResponses", await planCatalog())) {
        res.status(403).json(VENDOR_RESPONSES_CLOSED_BODY);
        return;
      }
      next();
    } catch (error) {
      next(error);
    }
  };
  return Object.assign(gate, { portalFeatures: ["vendorResponses"] as PlanFeature[] });
};

/* GET /api/organization/entitlements: the caller's organization's plan, RFP usage against the
   limit, and which features are unlocked. Any member may read it; the dashboard uses it for the
   counter and the locked states (ORG-602). */
export const createGetEntitlements = (load: LoadPlanState) =>
  async (req: Request, res: Response): Promise<void> => {
    try {
      const organization = await load((req as AuthenticatedRequest).user?.organizationId ?? "");
      if (!organization) {
        res.status(404).json({ success: false, code: "ORGANIZATION_NOT_FOUND", message: "Organization not found" });
        return;
      }
      res.status(200).json({ success: true, data: entitlementsOf(organization, await planCatalog()) });
    } catch (error) {
      console.error("Organization entitlements read error:", error instanceof Error ? error.name : "unknown");
      res.status(500).json({ success: false, code: "ENTITLEMENTS_ERROR", message: "Request failed" });
    }
  };

export const getEntitlements = createGetEntitlements(loadOrganizationPlanState);
