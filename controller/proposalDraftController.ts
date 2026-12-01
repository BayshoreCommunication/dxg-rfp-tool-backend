import crypto from "node:crypto";
import type { Response } from "express";
import type { AuthRequest } from "../middleware/auth";
import { durableJobDispatcher } from "../src/modules/durableJobs/composition";
import {
  parseDraftInput,
  parseSectionDecision,
  parseSectionKey,
  proposalDraftEnabled,
  ProposalDraftError,
} from "../src/modules/proposalDraft/domain";
import { proposalDraftRepository } from "../src/modules/proposalDraft/postgresProposalDraftRepository";
import { proposalExportEnabled, renderProposalExport } from "../src/modules/proposalDraft/exportDocument";
const context = (req: AuthRequest) => {
    if (!proposalDraftEnabled())
      throw new ProposalDraftError(
        "PROPOSAL_DRAFT_DISABLED",
        "Proposal drafting is disabled outside the approved Slice 2F test environment.",
        503,
      );
    if (!req.user?.organizationId || !req.user.userId)
      throw new ProposalDraftError(
        "AUTHENTICATION_REQUIRED",
        "Authentication required.",
        401,
      );
    return {
      organizationMongoId: req.user.organizationId,
      actorUserMongoId: req.user.userId,
      correlationId: String(
        req.headers["x-correlation-id"] || crypto.randomUUID(),
      ),
    };
  },
  proposalId = (x: string) => {
    if (!/^[0-9a-f]{24}$/i.test(x))
      throw new ProposalDraftError(
        "PROPOSAL_NOT_FOUND",
        "Proposal was not found.",
        404,
      );
    return x;
  },
  runId = (x: string) => {
    if (!/^[0-9a-f-]{36}$/i.test(x))
      throw new ProposalDraftError(
        "DRAFT_RUN_NOT_FOUND",
        "Draft run was not found.",
        404,
      );
    return x;
  },
  key = (req: AuthRequest) => {
    const x = String(req.headers["idempotency-key"] || "").trim();
    if (!x)
      throw new ProposalDraftError(
        "IDEMPOTENCY_KEY_REQUIRED",
        "Idempotency-Key is required.",
        400,
      );
    return x;
  },
  handle = (res: Response, e: unknown) => {
    const known = e instanceof ProposalDraftError,
      status = known ? e.status : 500,
      code = known ? e.code : "INTERNAL_ERROR";
    res
      .status(status)
      .json({
        title: known ? e.message : "Draft operation failed",
        status,
        code,
      });
  };
/**
 * The draft panel offers a download only when this environment serves one.
 * Without the flag on the read, the button rendered whenever a section was
 * accepted and a click in production landed on a raw 503 JSON page.
 */
const withExportFlag = <T extends object>(draft: T) => ({
  ...draft,
  exportEnabled: proposalExportEnabled(),
});
export const createProposalDraft = async (req: AuthRequest, res: Response) => {
  try {
    const c = context(req),
      r = await proposalDraftRepository.create({
        ...c,
        ...parseDraftInput(req.body as Record<string, unknown>),
        live: req.path.includes("live-draft-jobs"),
        proposalMongoId: proposalId(req.params.proposalId),
        idempotencyKey: key(req),
      });
    void durableJobDispatcher.dispatch().catch(() => undefined);
    res
      .status(r.created ? 202 : 200)
      .json({
        data: {
          runId: r.run.id,
          jobId: r.run.job_id,
          status: r.run.job_status,
          created: r.created,
        },
      });
  } catch (e) {
    handle(res, e);
  }
};
export const readProposalDraft = async (req: AuthRequest, res: Response) => {
  try {
    const c = context(req);
    res.json({
      data: withExportFlag(
        await proposalDraftRepository.read({
          ...c,
          proposalMongoId: proposalId(req.params.proposalId),
          runId: runId(req.params.runId),
        }),
      ),
    });
  } catch (e) {
    handle(res, e);
  }
};
export const latestProposalDraft = async (req: AuthRequest, res: Response) => {
  try {
    const c = context(req);
    res.json({
      data: withExportFlag(
        await proposalDraftRepository.read({
          ...c,
          proposalMongoId: proposalId(req.params.proposalId),
        }),
      ),
    });
  } catch (e) {
    handle(res, e);
  }
};

/**
 * Download the reviewed draft as a standalone RFP document.
 *
 * The draft is the document, not a source to merge back into the proposal: the
 * proposal holds structured questionnaire answers, and only three of the eleven
 * draft sections have a corresponding field there. This is also the only way to
 * get an RFP out of the authenticated app — a planner previously had to publish,
 * open the public share link, and use the browser print dialog.
 *
 * A read, not a publication. It renders what a human already accepted; it
 * changes nothing and sends nothing to anyone.
 */
export const exportProposalDraft = async (req: AuthRequest, res: Response) => {
  try {
    if (!proposalExportEnabled())
      throw new ProposalDraftError(
        "PROPOSAL_EXPORT_DISABLED",
        "Proposal export is not enabled in this environment.",
        503,
      );
    const c = context(req);
    const proposalMongoId = proposalId(req.params.proposalId);
    const { draft, eventName } = await proposalDraftRepository.readForExport({ ...c, proposalMongoId });

    const html = renderProposalExport({
      eventName,
      sections: draft.sections,
      gaps: draft.gaps,
      generatedAt: new Date(),
    });
    const filename = `${(eventName || "proposal").replace(/[^A-Za-z0-9 _-]/g, "").trim().replace(/\s+/g, "-").toLowerCase() || "proposal"}-rfp.html`;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(html);
  } catch (e) {
    handle(res, e);
  }
};

export const decideDraftSection = async (req: AuthRequest, res: Response) => {
  try {
    const c = context(req);
    const decision = parseSectionDecision(req.body as Record<string, unknown>);
    res.json({
      data: await proposalDraftRepository.decideSection({
        ...c,
        proposalMongoId: proposalId(req.params.proposalId),
        runId: runId(req.params.runId),
        sectionKey: parseSectionKey(req.params.sectionKey),
        decision: decision.decision,
        reason: decision.reason,
      }),
    });
  } catch (e) {
    handle(res, e);
  }
};

/* Regenerate one section as a NEW scoped run linked to its parent. The parent
   run and its sections stay immutable; the UI overlays the newest scoped run. */
export const regenerateDraftSection = async (req: AuthRequest, res: Response) => {
  try {
    const c = context(req);
    const parentRunId = runId(req.params.runId);
    const sectionKey = parseSectionKey(req.params.sectionKey);
    const parsed = parseDraftInput({
      expectedProposalVersion: (req.body as Record<string, unknown>)?.expectedProposalVersion,
      fixture: "synthetic-proposal-draft",
    });
    const parent = await proposalDraftRepository.read({
      ...c,
      proposalMongoId: proposalId(req.params.proposalId),
      runId: parentRunId,
    });
    if (parent.run.status !== "succeeded")
      throw new ProposalDraftError("DRAFT_RUN_NOT_REVIEWABLE", "Only completed drafts can be regenerated.", 409);
    const r = await proposalDraftRepository.create({
      ...c,
      ...parsed,
      live: parent.run.provider === "openai",
      proposalMongoId: proposalId(req.params.proposalId),
      idempotencyKey: key(req),
      sectionScope: sectionKey,
      parentRunId,
    });
    void durableJobDispatcher.dispatch().catch(() => undefined);
    res.status(r.created ? 202 : 200).json({
      data: { runId: r.run.id, jobId: r.run.job_id, status: r.run.job_status, sectionScope: sectionKey, parentRunId, created: r.created },
    });
  } catch (e) {
    handle(res, e);
  }
};
