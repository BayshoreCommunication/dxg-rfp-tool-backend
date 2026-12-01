import { Router } from "express";
import { getUsCities } from "../controller/locationsController";
import { authenticate } from "../middleware/auth";
import type { AuthRequest } from "../middleware/auth";
import { securityRateLimit } from "../middleware/securityRateLimit";

const router = Router();
// Typeahead traffic: generous, but bounded per signed-in user.
const lookupLimit = securityRateLimit({
  name: "location-lookup",
  limit: 600,
  windowMs: 15 * 60_000,
  identity: (req) => {
    const user = (req as AuthRequest).user;
    return user ? `${user.organizationId}:${user.userId}` : req.ip || "unknown";
  },
});

router.get("/locations/us-cities", authenticate, lookupLimit, getUsCities);

export default router;
