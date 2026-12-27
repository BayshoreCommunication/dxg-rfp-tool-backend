import express, { Router } from "express";
import { billingController } from "../controller/billingController";

// Subscriptions phase 3a: the Stripe webhook. Mounted at /api/v1/billing in server.ts BEFORE
// express.json(), because the signature is over the exact bytes Stripe sent. No session: the
// signature is the authentication.
const router = Router();
router.post("/stripe/webhook", express.raw({ type: "application/json", limit: "1mb" }), billingController.webhook);
export default router;
