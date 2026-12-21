import { passwordSignInEnabled } from "../../../middleware/passwordSignIn";
import { mongoSecurityAuditWriter } from "../auth/infrastructure/audit/mongoSecurityAuditWriter";
import { createOrganizationPlanManagement } from "./application/manageOrganizationPlans";
import { createOrganizationAccountDetail } from "./application/organizationAccountDetail";
import { createPlanCatalogManagement } from "./application/managePlanCatalog";
import { mongoPlanSubscribers } from "./infrastructure/mongoPlanSubscribers";
import { postgresPlanCatalogStore } from "./infrastructure/postgresPlanCatalogStore";
import { mongoOrganizationAccountSource } from "./infrastructure/mongoOrganizationAccountSource";
import { isValidOrganizationId, mongoOrganizationPlanDirectory } from "./infrastructure/mongoOrganizationPlanDirectory";
import { invalidatePlanCatalog, planCatalog } from "./infrastructure/postgresPlanCatalog";

export const organizationPlanManagement = createOrganizationPlanManagement({
  directory: mongoOrganizationPlanDirectory,
  isValidId: isValidOrganizationId,
  catalog: () => planCatalog(),
});

export const organizationAccountDetail = createOrganizationAccountDetail({
  source: mongoOrganizationAccountSource,
  planHistory: mongoOrganizationPlanDirectory,
  audit: mongoSecurityAuditWriter,
  isValidId: isValidOrganizationId,
  passwordSignInEnabled,
  catalog: () => planCatalog(),
});

export const planCatalogManagement = createPlanCatalogManagement({
  store: postgresPlanCatalogStore,
  subscribers: mongoPlanSubscribers,
  invalidate: invalidatePlanCatalog,
});
