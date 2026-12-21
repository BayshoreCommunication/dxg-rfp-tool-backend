import { Router } from "express";
import {
  createAssistantThread,
  deleteAssistantThread,
  getAssistantAccess,
  getAssistantQualityReport,
  getAssistantThread,
  listAssistantThreads,
  patchAssistantThread,
  putAssistantFeedback,
  recordAssistantProductEvent,
  restoreAssistantThread,
  streamAssistantMessage,
} from "../controller/platformAssistantController";
import { authenticate, authorizeAction } from "../middleware/auth";

import { requirePlanFeature } from "../src/modules/entitlements/http/planGate";
// Phase 2c: switchable, report_only until staff turn it on. Reading, renaming and deleting threads
// stay open on every plan; starting a thread and asking a question are the checked uses.
const assistantPlan = requirePlanFeature("assistant");
const router = Router();

router.get(
  "/assistant/access",
  authenticate,
  authorizeAction("assistant:use"),
  getAssistantAccess,
);
router.get(
  "/ai/assistant-quality",
  authenticate,
  authorizeAction("security:admin"),
  getAssistantQualityReport,
);
router.post(
  "/assistant/analytics/events",
  authenticate,
  authorizeAction("assistant:use"),
  recordAssistantProductEvent,
);
router.get(
  "/assistant/threads",
  authenticate,
  authorizeAction("assistant:use"),
  listAssistantThreads,
);
router.post(
  "/assistant/threads",
  authenticate,
  authorizeAction("assistant:use"),
  assistantPlan,
  createAssistantThread,
);
router.get(
  "/assistant/threads/:threadId",
  authenticate,
  authorizeAction("assistant:use"),
  getAssistantThread,
);
router.patch(
  "/assistant/threads/:threadId",
  authenticate,
  authorizeAction("assistant:use"),
  patchAssistantThread,
);
router.delete(
  "/assistant/threads/:threadId",
  authenticate,
  authorizeAction("assistant:use"),
  deleteAssistantThread,
);
router.post(
  "/assistant/threads/:threadId/restore",
  authenticate,
  authorizeAction("assistant:use"),
  restoreAssistantThread,
);
router.put(
  "/assistant/threads/:threadId/messages/:messageId/feedback",
  authenticate,
  authorizeAction("assistant:use"),
  putAssistantFeedback,
);
router.post(
  "/assistant/threads/:threadId/messages",
  authenticate,
  authorizeAction("assistant:use"),
  assistantPlan,
  streamAssistantMessage,
);

export default router;
