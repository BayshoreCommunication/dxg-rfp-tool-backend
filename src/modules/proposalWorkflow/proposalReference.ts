import crypto from "node:crypto";
import Proposal from "../../../modal/proposalsModel";
import { synchronizeProposalReference } from "../dataFoundation/composition";
import { activeProposalWorkflowFingerprintContent } from "../proposals/domain/workflowSections";
import { ProposalWorkflowError } from "./domain";

type WorkflowContext = {
  organizationMongoId: string;
  actorUserMongoId: string;
  correlationId: string;
};

type EnsureProposalReference = (ctx: WorkflowContext, proposalMongoId: string) => Promise<void>;
type ProposalRecord = Record<string, unknown> & { _id?: unknown; userId?: unknown };

const referenceMissing = (error: unknown): boolean =>
  error instanceof ProposalWorkflowError && error.code === "PROPOSAL_NOT_FOUND";

const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
};
const activeChecksum = (proposal: ProposalRecord) =>
  crypto
    .createHash("sha256")
    .update(JSON.stringify(canonical(activeProposalWorkflowFingerprintContent(proposal))))
    .digest("hex");

/* Backfill a missing rfpilot.proposal_references row for a proposal the
   controller has already authorized through the RFP access policy.

   The row belongs to the proposal's OWNER, not to whoever opened it: a teammate
   or organization admin may open the editor, and recording them as owner would
   reassign the reference. The conversation repair is owner-only by design, so
   it cannot serve here — for a non-owner it reports "not found", which is the
   production failure this replaces. */
export const createEnsureWorkflowProposalReference =
  (dependencies: {
    findProposal: (organizationMongoId: string, proposalMongoId: string) => Promise<ProposalRecord | null>;
    synchronize: typeof synchronizeProposalReference;
  }): EnsureProposalReference =>
  async (ctx, proposalMongoId) => {
    const proposal = await dependencies.findProposal(ctx.organizationMongoId, proposalMongoId);
    if (!proposal?.userId) throw new ProposalWorkflowError("PROPOSAL_NOT_FOUND", "Proposal was not found.", 404);
    const checksum = activeChecksum(proposal);
    const result = await dependencies.synchronize({
      organizationMongoId: ctx.organizationMongoId,
      ownerUserMongoId: String(proposal.userId),
      proposalMongoId,
      sourceVersion: checksum,
      sourceChecksum: checksum,
      correlationId: ctx.correlationId,
      eventType: "proposal.reference.backfilled",
    });
    if (result.kind !== "synchronized") throw new Error(result.kind);
  };

export const ensureWorkflowProposalReference = createEnsureWorkflowProposalReference({
  findProposal: (organizationMongoId, proposalMongoId) =>
    Proposal.findOne({ _id: proposalMongoId, organizationId: organizationMongoId, isArchived: { $ne: true } }).lean<ProposalRecord>(),
  synchronize: synchronizeProposalReference,
});

/* The workflow joins its proposal through rfpilot.proposal_references, which
   only the best-effort dual-write creates. When the row is missing, repair it
   and retry once (docs/architecture/POSTGRES_DATA_FOUNDATION.md, "On-demand
   repair"). A proposal that is genuinely gone keeps its 404; a data-foundation
   failure during the repair is a 503. */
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
        if (referenceMissing(repairError)) throw error;
        throw new ProposalWorkflowError("ORGANIZATION_NOT_READY", "Organization data foundation is unavailable.", 503);
      }
      return operation();
    }
  };

export const withWorkflowProposalReference = createWithWorkflowProposalReference(ensureWorkflowProposalReference);
