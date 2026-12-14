import { Router } from "express";
import { billingController } from "../controller/billingController";
import { authenticate, authorizeAction } from "../middleware/auth";
import { securityRateLimit } from "../middleware/securityRateLimit";

// Subscriptions phase 3a. Mounted at /api/organization. The Owner starts a checkout or opens the
// Stripe portal (billing:manage, Owner only); the service checks it again.
const router = Router();
const billingWrites = securityRateLimit({ name: "organization-billing", limit: 20, windowMs: 15 * 60_000 });
router.post("/billing/checkout", authenticate, authorizeAction("billing:manage"), billingWrites, billingController.checkout);
router.post("/billing/portal", authenticate, authorizeAction("billing:manage"), billingWrites, billingController.portal);
export default router;
