import { ensureConversationProposalReference } from "../conversations/conversationProposalReference";
import { ConversationError } from "../conversations/domain";
import { ProposalWorkflowError } from "./domain";

type WorkflowContext = {
  organizationMongoId: string;
  actorUserMongoId: string;
  correlationId: string;
};

type EnsureProposalReference = (ctx: WorkflowContext, proposalMongoId: string) => Promise<void>;

const referenceMissing = (error: unknown): boolean =>
  error instanceof ProposalWorkflowError && error.code === "PROPOSAL_NOT_FOUND";

/* The workflow joins its proposal through rfpilot.proposal_references, which
   only the best-effort dual-write path creates. A proposal the planner owns in
   MongoDB can still be unknown to PostgreSQL, and the editor then showed
   "Proposal was not found." above a stepper stuck on "Loading…" until something
   else (a chat message, an upload) happened to repair the row.

   Same on-demand repair as conversations and document sources
   (docs/architecture/POSTGRES_DATA_FOUNDATION.md, "On-demand repair"):
   re-validate ownership against MongoDB, synchronize the reference, retry once. */
export const createWithWorkflowProposalReference =
  (ensure: EnsureProposalReference) =>
  async <T>(ctx: WorkflowContext, proposalMongoId: string, operation: () => Promise<T>): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      if (!referenceMissing(error)) throw error;
      try {
        await ensure(ctx, proposalMongoId);
      } catch (repairError) {
        // Ownership genuinely failed: keep the original 404 rather than
        // reporting a data-foundation outage.
        if (repairError instanceof ConversationError && repairError.code === "PROPOSAL_NOT_FOUND") throw error;
        throw new ProposalWorkflowError("ORGANIZATION_NOT_READY", "Organization data foundation is unavailable.", 503);
      }
      return operation();
    }
  };

export const withWorkflowProposalReference = createWithWorkflowProposalReference(ensureConversationProposalReference);
