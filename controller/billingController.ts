import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import type { AuthRequest } from "../middleware/auth";
import type { PlanStaff } from "../src/modules/entitlements/application/manageOrganizationPlans";
import type { Billing, BillingMember } from "../src/modules/billing/application/billing";
import { BillingError } from "../src/modules/billing/domain/billing";
import { billing as defaultBilling } from "../src/modules/billing/composition";

// Subscriptions phase 3a: Stripe checkout, the Stripe portal, staff price creation and the webhook.

const body = (req: Request): Record<string, unknown> =>
  typeof req.body === "object" && req.body !== null && !Buffer.isBuffer(req.body) ? (req.body as Record<string, unknown>) : {};

const memberFrom = (req: AuthRequest): BillingMember => {
  const user = req.user;
  if (!user?.userId || !user.organizationId) throw new BillingError("AUTHENTICATION_REQUIRED", "Authentication required.", 401);
  return { organizationId: user.organizationId, userId: user.userId, roles: user.roles ?? [] };
};

const staffFrom = (req: AuthRequest): PlanStaff => {
  const user = req.user;
  if (!user?.userId || !user.organizationId) throw new BillingError("AUTHENTICATION_REQUIRED", "Authentication required.", 401);
  return {
    adminId: user.userId,
    organizationId: user.organizationId,
    role: user.role,
    accountType: user.accountType,
    correlationId: (req as AuthRequest & { correlationId?: string }).correlationId ?? randomUUID(),
  };
};

const fail = (res: Response, error: unknown): void => {
  if (error instanceof BillingError) {
    res.status(error.status).json({ success: false, code: error.code, message: error.message });
    return;
  }
  console.error("Billing error:", error instanceof Error ? error.message : "unknown");
  res.status(502).json({ success: false, code: "BILLING_PROVIDER_ERROR", message: "Billing is unavailable right now. Try again shortly." });
};

export const createBillingController = (service: Billing = defaultBilling) => {
  const handle = (run: (req: AuthRequest) => Promise<unknown>) => async (req: AuthRequest, res: Response) => {
    try {
      res.status(200).json({ success: true, data: await run(req) });
    } catch (error) {
      fail(res, error);
    }
  };
  return {
    checkout: handle((req) => service.checkout(memberFrom(req), body(req))),
    portal: handle((req) => service.portal(memberFrom(req))),
    createStripePrices: handle((req) =>
      service.createStripePrices(staffFrom(req), String(req.params.planKey ?? ""), req.params.version, body(req))),
    graceDays: handle((req) => service.graceDays(staffFrom(req))),
    setGraceDays: handle((req) => service.setGraceDays(staffFrom(req), body(req))),
    /** Stripe retries anything but a 2xx, so a failure to store or apply answers 500. A bad
        signature answers 400 (Stripe retries that too, and a forged request gets nothing). */
    async webhook(req: Request, res: Response) {
      try {
        const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const result = await service.webhook(raw, req.header("stripe-signature") ?? undefined);
        res.status(200).json({ received: true, outcome: result.outcome });
      } catch (error) {
        if (error instanceof BillingError && error.status < 500) {
          res.status(error.status).json({ received: false, code: error.code });
          return;
        }
        console.error("billing.webhook.failed", error instanceof Error ? error.message : "unknown");
        res.status(error instanceof BillingError ? error.status : 500).json({ received: false });
      }
    },
  };
};

export const billingController = createBillingController();
