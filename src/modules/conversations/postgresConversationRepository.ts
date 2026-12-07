/* eslint-disable @typescript-eslint/no-explicit-any */
import type { PoolClient } from "pg";
import { v7 as uuidv7 } from "uuid";
import { withPostgresTransaction } from "../../../config/postgres";
import { safeLog } from "../../shared/observability/safeTelemetry";
import { syncFieldGapQuestions } from "./fieldGapQuestions";
import { buildIntakeProgress } from "./intakeProgress";
import { mongoPathFor } from "../candidateApplication/canonicalMapping";
import { planExtractionQuestions, reconcileQuestionDuplicates } from "./questionReconciliation";
import {
  CANONICAL_STANDALONE_VIDEO_RECORDING_ROOT,
  isRetiredProposalWorkflowPath,
  LEGACY_STANDALONE_VIDEO_RECORDING_ROOT,
  proposalWorkflowSectionEnabled,
} from "../proposals/domain/workflowSections";
import { PROPOSAL_CONTEXT_INPUT_VERSION } from "../proposalContext/domain";
import { PROPOSAL_DRAFT_INPUT_VERSION } from "../proposalDraft/domain";
import {
  ConversationError,
  questionImpact,
  questionAnswerType,
  questionPrompt,
  suggestedAnswerFor,
  usLocationAnswerText,
  ROOM_SCHEDULE_ASSISTANT_ACTIONS,
  ROOM_SCHEDULE_GUIDANCE_MESSAGE,
  runStatusMessage,
  type MessageIntent,
} from "./domain";

type Ctx = { organizationMongoId: string; actorUserMongoId: string; correlationId: string };

const tenant = async (c: PoolClient, external: string) => {
  await c.query("SELECT set_config('app.organization_mongo_id',$1,true)", [external]);
  const r = await c.query<{ id: string }>(
    "SELECT id FROM rfpilot.organizations WHERE external_mongo_id=$1 AND status='active'",
    [external],
  );
  if (!r.rows[0]) throw new ConversationError("ORGANIZATION_NOT_READY", "Organization data foundation is unavailable.", 503);
  await c.query("SELECT set_config('app.organization_id',$1,true)", [r.rows[0].id]);
  return r.rows[0].id;
};

const proposal = async (c: PoolClient, id: string, actor: string) => {
  const r = await c.query<{ id: string }>(
    "SELECT p.id FROM rfpilot.proposal_references p JOIN rfpilot.users u ON u.id=p.owner_user_id WHERE p.external_mongo_id=$1 AND u.external_mongo_id=$2 AND u.status='active'",
    [id, actor],
  );
  if (!r.rows[0]) throw new ConversationError("PROPOSAL_NOT_FOUND", "Proposal was not found.", 404);
  return r.rows[0].id;
};

const audit = async (c: PoolClient, org: string, actor: string, action: string, targetType: string, targetId: string, correlationId: string, metadata: Record<string, unknown>) => {
  await c.query(
    "INSERT INTO rfpilot.audit_events(id,organization_id,actor_external_user_id,action,target_type,target_id,decision,correlation_id,metadata) VALUES($1,$2,$3,$4,$5,$6,'allowed',$7,$8::jsonb)",
    [uuidv7(), org, actor, action, targetType, targetId, correlationId, JSON.stringify(metadata)],
  );
};

const getOrCreateConversation = async (c: PoolClient, org: string, proposalRefId: string, actor: string) => {
  await c.query(
    `INSERT INTO rfpilot.conversations(id,organization_id,proposal_reference_id,owner_external_user_id)
     VALUES($1,$2,$3,$4)
     ON CONFLICT(proposal_reference_id) DO NOTHING`,
    [uuidv7(), org, proposalRefId, actor],
  );
  // Reads call this helper too. Selecting the existing row separately keeps a
  // read from pretending the conversation changed and makes concurrent first
  // reads safe after the INSERT conflict has resolved.
  const r = await c.query<any>(
    "SELECT * FROM rfpilot.conversations WHERE proposal_reference_id=$1",
    [proposalRefId],
  );
  if (!r.rows[0]) throw new Error("Conversation could not be initialized");
  return r.rows[0];
};

// Refresh pending assistant messages from their linked run state so a finished
// run becomes a completed assistant turn on the next read (write-on-read).
// Failed draft turns are also rechecked: older workers could mark a run failed
// before its durable retry, and the same run may since have succeeded.
const materializeRuns = async (c: PoolClient, conversationId: string) => {
  const pending = await c.query<any>(
    `SELECT id,run_type,run_id,status,content
       FROM rfpilot.conversation_messages
      WHERE conversation_id=$1
        AND run_id IS NOT NULL
        AND (status='pending' OR (status='failed' AND run_type='proposal_draft'))`,
    [conversationId],
  );
  for (const message of pending.rows) {
    const table = message.run_type === "proposal_context" ? "proposal_context_runs" : "proposal_draft_runs";
    const inputVersion =
      message.run_type === "proposal_context"
        ? PROPOSAL_CONTEXT_INPUT_VERSION
        : PROPOSAL_DRAFT_INPUT_VERSION;
    const run = await c.query<{ status: string }>(
      `SELECT r.status
         FROM rfpilot.${table} r
         JOIN rfpilot.ai_jobs j ON j.id=r.job_id AND j.input_version=$2
        WHERE r.id=$1`,
      [message.run_id, inputVersion],
    );
    const status = run.rows[0]?.status;
    if (!status) continue;
    const messageStatus = ["queued", "running"].includes(status)
      ? "pending"
      : status === "succeeded"
        ? "complete"
        : "failed";
    const content = runStatusMessage(message.run_type, status);
    if (message.status === messageStatus && message.content === content) continue;
    await c.query(
      "UPDATE rfpilot.conversation_messages SET status=$2,content=$3,updated_at=now() WHERE id=$1",
      [message.id, messageStatus, content],
    );
  }
};

// Chat replies are durable jobs rather than request-scoped work. Normally the
// worker settles the linked placeholder directly; this read-time repair also
// covers cancellation, an exhausted lease, or a worker crash after the job
// became terminal but before the message was updated.
const materializeChatJobs = async (c: PoolClient, conversationId: string) => {
  await c.query(
    `UPDATE rfpilot.conversation_messages m
        SET status='failed',
            content='The assistant could not complete this response. Please try again.',
            actions='[]'::jsonb,
            updated_at=now()
       FROM rfpilot.ai_jobs j
      WHERE m.conversation_id=$1
        AND m.role='assistant'
        AND m.status='pending'
        AND m.run_id IS NULL
        AND m.job_id=j.id
        AND j.job_type='conversation_chat'
        AND j.status IN ('failed','cancelled','dead_letter')`,
    [conversationId],
  );
};

const latestSucceededContextRun = async (c: PoolClient, proposalRefId: string) => {
  const r = await c.query<{ id: string }>(
    `SELECT r.id
       FROM rfpilot.proposal_context_runs r
       JOIN rfpilot.ai_jobs j
         ON j.id=r.job_id AND j.input_version=$2
      WHERE r.proposal_reference_id=$1 AND r.status='succeeded'
      ORDER BY r.created_at DESC LIMIT 1`,
    [proposalRefId, PROPOSAL_CONTEXT_INPUT_VERSION],
  );
  return r.rows[0]?.id ?? null;
};

const activeQuestionCount = async (
  c: PoolClient,
  proposalRefId: string,
  status: "open" | "answered",
) => {
  const result = await c.query<{ n: number }>(
    `SELECT count(*)::int n
       FROM rfpilot.clarification_questions q
       LEFT JOIN rfpilot.proposal_context_runs cr ON cr.id=q.context_run_id
       LEFT JOIN rfpilot.ai_jobs cj
         ON cj.id=cr.job_id AND cj.input_version=$3
      WHERE q.proposal_reference_id=$1 AND q.status=$2
        AND (q.context_run_id IS NULL OR cj.id IS NOT NULL)
        AND ($4::boolean OR NOT EXISTS(
          SELECT 1
            FROM jsonb_array_elements_text(coalesce(q.canonical_paths,'[]'::jsonb)) retired(path)
           WHERE retired.path=$5 OR retired.path LIKE $5||'/%'
              OR retired.path=$6 OR retired.path LIKE $6||'/%'
        ))`,
    [
      proposalRefId,
      status,
      PROPOSAL_CONTEXT_INPUT_VERSION,
      proposalWorkflowSectionEnabled("video_recording"),
      LEGACY_STANDALONE_VIDEO_RECORDING_ROOT,
      CANONICAL_STANDALONE_VIDEO_RECORDING_ROOT,
    ],
  );
  return Number(result.rows[0]?.n ?? 0);
};

const activeMessageCount = async (
  c: PoolClient,
  conversationId: string,
  pendingOnly = false,
) => {
  const result = await c.query<{ n: number }>(
    `SELECT count(*)::int n FROM rfpilot.conversation_messages m
      WHERE m.conversation_id=$1 ${pendingOnly ? "AND m.status='pending'" : ""}
        AND NOT(
          m.run_type='proposal_context' AND m.run_id IS NOT NULL AND NOT EXISTS(
            SELECT 1 FROM rfpilot.proposal_context_runs r
            JOIN rfpilot.ai_jobs j ON j.id=r.job_id AND j.input_version=$2
            WHERE r.id=m.run_id
          )
        )
        AND NOT(
          m.run_type='proposal_draft' AND m.run_id IS NOT NULL AND NOT EXISTS(
            SELECT 1 FROM rfpilot.proposal_draft_runs r
            JOIN rfpilot.ai_jobs j ON j.id=r.job_id AND j.input_version=$3
            WHERE r.id=m.run_id
          )
        )
        AND NOT EXISTS(
          SELECT 1 FROM rfpilot.clarification_questions q
          LEFT JOIN rfpilot.proposal_context_runs cr ON cr.id=q.context_run_id
          LEFT JOIN rfpilot.ai_jobs cj ON cj.id=cr.job_id AND cj.input_version=$2
          WHERE q.answered_message_id=m.id AND (
            (q.context_run_id IS NOT NULL AND cj.id IS NULL) OR
            ($4::boolean=false AND EXISTS(
              SELECT 1 FROM jsonb_array_elements_text(coalesce(q.canonical_paths,'[]'::jsonb)) retired(path)
              WHERE retired.path=$5 OR retired.path LIKE $5||'/%'
                 OR retired.path=$6 OR retired.path LIKE $6||'/%'
            ))
          )
        )`,
    [
      conversationId,
      PROPOSAL_CONTEXT_INPUT_VERSION,
      PROPOSAL_DRAFT_INPUT_VERSION,
      proposalWorkflowSectionEnabled("video_recording"),
      LEGACY_STANDALONE_VIDEO_RECORDING_ROOT,
      CANONICAL_STANDALONE_VIDEO_RECORDING_ROOT,
    ],
  );
  return Number(result.rows[0]?.n ?? 0);
};

// Retired-field questions remain useful audit history after they are answered,
// but an unanswered card must not point a planner at a section that no longer
// exists. Superseding is reversible and keeps every original row intact.
const supersedeRetiredOpenQuestions = async (
  c: PoolClient,
  proposalRefId: string,
) => {
  const open = await c.query<{ id: string; canonical_paths: unknown }>(
    `SELECT id,canonical_paths
       FROM rfpilot.clarification_questions
      WHERE proposal_reference_id=$1 AND status='open'`,
    [proposalRefId],
  );
  const retiredIds = open.rows
    .filter((row) => {
      const paths = Array.isArray(row.canonical_paths)
        ? row.canonical_paths.filter(
            (path): path is string => typeof path === "string",
          )
        : [];
      return paths.some(isRetiredProposalWorkflowPath);
    })
    .map((row) => row.id);
  if (!retiredIds.length) return;
  await c.query(
    `UPDATE rfpilot.clarification_questions
        SET status='superseded',updated_at=now()
      WHERE id=ANY($1::uuid[])`,
    [retiredIds],
  );
};

// Promote extraction issues from the latest succeeded run into clarification
// questions with a lifecycle; questions from older runs are superseded.
const syncQuestions = async (c: PoolClient, org: string, proposalRefId: string, conversationId: string) => {
  await supersedeRetiredOpenQuestions(c, proposalRefId);
  const runId = await latestSucceededContextRun(c, proposalRefId);
  if (!runId) return;
  // Ordinary field questions are superseded by a newer run. A stale "what is
  // the room count?" is fine to replace, but a blocking CROSS_SOURCE_CONFLICT
  // is a decision the planner still owes: wiping it on the next run meant a
  // conflict raised by one extraction was destroyed by the following one,
  // leaving the proposal holding whichever value happened to land first with
  // nothing on screen to say two sources had disagreed.
  await c.query(
    `UPDATE rfpilot.clarification_questions SET status='superseded',updated_at=now()
      WHERE proposal_reference_id=$1 AND status='open' AND context_run_id<>$2
        AND severity<>'blocking' AND issue_code !~* 'CONFLICT|PROMPT_INJECTION'`,
    [proposalRefId, runId],
  );
  const issues = await c.query<{ code: string; severity: string; paths: string[] }>(
    "SELECT code,severity,paths FROM rfpilot.proposal_context_issues WHERE run_id=$1 ORDER BY ordinal",
    [runId],
  );
  const planned = planExtractionQuestions(issues.rows);
  // Retire older diagnostic-shaped questions from this same run as well.
  // Their source issues remain intact; only actionable field questions belong
  // in onboarding. Answered/skipped rows and decisions retain their history.
  await c.query(
    `UPDATE rfpilot.clarification_questions SET status='superseded',updated_at=now()
      WHERE proposal_reference_id=$1 AND context_run_id=$2 AND status='open'
        AND severity<>'blocking' AND issue_code !~* 'CONFLICT|PROMPT_INJECTION'
        AND issue_code<>ALL($3::text[])`,
    [proposalRefId, runId, planned.map(question => question.code)],
  );
  const insertQuestion = (code: string, severity: string, paths: string[], prompt: string) =>
    c.query<{ id: string }>(
      `INSERT INTO rfpilot.clarification_questions(id,organization_id,proposal_reference_id,conversation_id,context_run_id,issue_code,severity,canonical_paths,prompt)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)
       ON CONFLICT(proposal_reference_id,context_run_id,issue_code) DO NOTHING
       RETURNING id`,
      [uuidv7(), org, proposalRefId, conversationId, runId, code, severity, JSON.stringify(paths), prompt.slice(0, 1000)],
    );
  for (const question of planned)
    await insertQuestion(question.code, question.severity, question.paths, question.prompt);
};

const messagePayload = (row: any, attachments: any[]) => ({
  id: row.id,
  ordinal: row.ordinal,
  role: row.role,
  kind: row.kind,
  content: row.content,
  actions: Array.isArray(row.actions) ? row.actions : [],
  intent: row.intent,
  runType: row.run_type,
  runId: row.run_id,
  jobId: row.job_id,
  status: row.status,
  createdAt: row.created_at,
  attachments: attachments.filter((a) => a.message_id === row.id).map((a) => ({ sourceId: a.source_id, role: a.role, filename: a.original_filename ?? a.safe_filename ?? null, sourceStatus: a.source_status ?? null })),
});

export const conversationRepository = {
  async read(ctx: Ctx & { proposalMongoId: string; limit?: number }) {
    return withPostgresTransaction(async (c) => {
      const org = await tenant(c, ctx.organizationMongoId);
      const proposalRefId = await proposal(c, ctx.proposalMongoId, ctx.actorUserMongoId);
      const conversation = await getOrCreateConversation(c, org, proposalRefId, ctx.actorUserMongoId);
      await materializeRuns(c, conversation.id);
      await materializeChatJobs(c, conversation.id);
      await syncQuestions(c, org, proposalRefId, conversation.id);
      // Key questions must also appear when there are no sources at all, so a
      // proposal started by conversation still gets asked what matters.
      const intakeProposal = await syncFieldGapQuestions(c, org, proposalRefId, conversation.id, {
        organizationMongoId: ctx.organizationMongoId,
        actorUserMongoId: ctx.actorUserMongoId,
        proposalMongoId: ctx.proposalMongoId,
      });
      await reconcileQuestionDuplicates(c, proposalRefId, PROPOSAL_CONTEXT_INPUT_VERSION);
      const limit = Math.min(Math.max(ctx.limit ?? 200, 1), 500);
      const questions = await c.query<any>(
        `SELECT q.id,q.issue_code,q.severity,q.canonical_paths,q.prompt,
                CASE
                  WHEN q.status='superseded' AND q.answered_message_id IS NOT NULL THEN 'answered'
                  ELSE q.status
                END status,
                q.answered_message_id,answer.content answered_content,
                q.context_run_id,q.created_at,
                (q.context_run_id IS NULL OR EXISTS(
                  SELECT 1 FROM rfpilot.proposal_context_runs r
                  JOIN rfpilot.ai_jobs j
                    ON j.id=r.job_id AND j.input_version=$2
                  WHERE r.id=q.context_run_id
                )) current_context
           FROM rfpilot.clarification_questions q
           LEFT JOIN rfpilot.conversation_messages answer
             ON answer.id=q.answered_message_id
          WHERE q.proposal_reference_id=$1 AND (
            q.status IN('open','answered','dismissed') OR
            (q.status='superseded' AND q.answered_message_id IS NOT NULL)
          )
          ORDER BY q.created_at`,
        [proposalRefId, PROPOSAL_CONTEXT_INPUT_VERSION],
      );
      const activeQuestions = questions.rows.filter((question) => {
        const paths = Array.isArray(question.canonical_paths)
          ? question.canonical_paths
          : [];
        return question.current_context === true &&
          !paths.some(isRetiredProposalWorkflowPath);
      });
      const retiredAnswerMessageIds = questions.rows
        .filter((question) => !activeQuestions.includes(question))
        .map((question) => question.answered_message_id)
        .filter((id): id is string => typeof id === "string");
      const staleRunMessages = await c.query<{ id: string }>(
        `SELECT m.id FROM rfpilot.conversation_messages m
          WHERE m.conversation_id=$1 AND m.run_id IS NOT NULL AND (
            (m.run_type='proposal_context' AND NOT EXISTS(
              SELECT 1 FROM rfpilot.proposal_context_runs r
              JOIN rfpilot.ai_jobs j ON j.id=r.job_id AND j.input_version=$2
              WHERE r.id=m.run_id
            )) OR
            (m.run_type='proposal_draft' AND NOT EXISTS(
              SELECT 1 FROM rfpilot.proposal_draft_runs r
              JOIN rfpilot.ai_jobs j ON j.id=r.job_id AND j.input_version=$3
              WHERE r.id=m.run_id
            ))
          )`,
        [
          conversation.id,
          PROPOSAL_CONTEXT_INPUT_VERSION,
          PROPOSAL_DRAFT_INPUT_VERSION,
        ],
      );
      const excludedMessageIds = [
        ...new Set([
          ...retiredAnswerMessageIds,
          ...staleRunMessages.rows.map((row) => row.id),
        ]),
      ];
      const messages = await c.query<any>(
        `SELECT * FROM rfpilot.conversation_messages
          WHERE conversation_id=$1 AND id<>ALL($3::uuid[])
          ORDER BY ordinal DESC LIMIT $2`,
        [conversation.id, limit, excludedMessageIds],
      );
      const rows = messages.rows.reverse();
      const activeMessageCount = await c.query<{ n: number }>(
        `SELECT count(*)::int n FROM rfpilot.conversation_messages
          WHERE conversation_id=$1 AND id<>ALL($2::uuid[])`,
        [conversation.id, excludedMessageIds],
      );
      const attachments = rows.length
        ? (await c.query<any>(
            `SELECT a.message_id,a.source_id,a.role,o.original_filename,o.safe_filename,s.status source_status
             FROM rfpilot.conversation_message_attachments a
             JOIN rfpilot.document_sources s ON s.id=a.source_id
             LEFT JOIN rfpilot.document_objects o ON o.source_id=s.id
             WHERE a.message_id=ANY($1::uuid[])`,
            [rows.map((row) => row.id)],
          )).rows
        : [];
      // A conflict question asks "which value is correct?" — so it should offer
      // the values that actually disagreed, not a free-text box the planner has
      // to retype into. The candidates are already persisted per run, so this
      // needs no new storage.
      const conflicts = activeQuestions.filter(
        (q) => q.issue_code === "CROSS_SOURCE_CONFLICT" && q.context_run_id && (q.canonical_paths || []).length === 1,
      );
      const conflictOptions = new Map<string, string[]>();
      if (conflicts.length) {
        const candidateValues = await c.query<{ run_id: string; path: string; value: unknown }>(
          `SELECT run_id,path,value FROM rfpilot.proposal_context_operations
            WHERE run_id=ANY($1::uuid[]) AND path=ANY($2::text[]) ORDER BY ordinal`,
          [
            [...new Set(conflicts.map((q) => q.context_run_id))],
            [...new Set(conflicts.map((q) => q.canonical_paths[0]))],
          ],
        );
        for (const row of candidateValues.rows) {
          const key = `${row.run_id}|${row.path}`;
          const value = typeof row.value === "string" ? row.value : JSON.stringify(row.value);
          const existing = conflictOptions.get(key) ?? [];
          if (!existing.includes(value)) conflictOptions.set(key, [...existing, value]);
        }
      }
      // Keep extraction-backed values attached to both open and answered
      // questions. The assistant workspace applies safe defaults automatically,
      // then continues to show them as an editable review instead of making the
      // planner confirm every field. Conflict questions remain excluded: their
      // whole point is that the candidates disagree.
      const suggestions = new Map<string, unknown>();
      const isLocationQuestion = (paths: string[]) => questionAnswerType(paths).answerType === "us_location";
      const reviewableFieldPaths = [...new Set(
        activeQuestions
          .filter((q) => (q.status === "open" || q.status === "answered") && q.issue_code !== "CROSS_SOURCE_CONFLICT" &&
            ((q.canonical_paths || []).length === 1 || isLocationQuestion(q.canonical_paths || [])))
          .flatMap((q) => q.canonical_paths as string[]),
      )];
      // A us_location question is prefilled from extraction candidates first,
      // then from what the proposal already holds (a city written from a brief).
      const proposalValue = (path: string): unknown => {
        const mongoPath = mongoPathFor(path);
        return intakeProposal && mongoPath
          ? mongoPath.split(".").reduce<unknown>((node, key) =>
              node && typeof node === "object" ? (node as Record<string, unknown>)[key] : undefined, intakeProposal)
          : undefined;
      };
      const locationSuggestion = (paths: string[]): string | null => {
        const value = (path: string | undefined) =>
          path ? (suggestions.has(path) ? suggestions.get(path) : proposalValue(path)) : undefined;
        return usLocationAnswerText(value(paths[0]), value(paths[1]));
      };
      if (reviewableFieldPaths.length) {
        const latestRunId = await latestSucceededContextRun(c, proposalRefId);
        if (latestRunId) {
          const candidateRows = await c.query<{ path: string; value: unknown }>(
            `SELECT path,value FROM rfpilot.proposal_context_operations
              WHERE run_id=$1 AND path=ANY($2::text[]) ORDER BY ordinal`,
            [latestRunId, reviewableFieldPaths],
          );
          // Later operations win: within one run a later ordinal supersedes an
          // earlier value for the same path.
          for (const row of candidateRows.rows) suggestions.set(row.path, row.value);
        }
      }
      return {
        conversation: { id: conversation.id, title: conversation.title, status: conversation.status, messageCount: Number(activeMessageCount.rows[0]?.n ?? 0), updatedAt: conversation.updated_at },
        intakeProgress: intakeProposal ? buildIntakeProgress(intakeProposal, activeQuestions) : null,
        messages: rows.map((row) => messagePayload(row, attachments)),
        questions: activeQuestions.map((q) => {
          const paths: string[] = Array.isArray(q.canonical_paths) ? q.canonical_paths : [];
          const conflicting = conflictOptions.get(`${q.context_run_id}|${paths[0]}`) ?? [];
          const { answerType, options } =
            conflicting.length > 1
              ? { answerType: "choice" as const, options: conflicting }
              : questionAnswerType(paths);
          const answeredValue =
            q.status === "answered" && typeof q.answered_content === "string"
              ? suggestedAnswerFor(paths, q.answered_content) ??
                (paths.length > 1 && q.answered_content.trim()
                  ? q.answered_content.trim()
                  : null)
              : null;
          const extractedValue = isLocationQuestion(paths)
            ? (q.status === "open" || q.status === "answered") ? locationSuggestion(paths) : null
            : (q.status === "open" || q.status === "answered") &&
            q.issue_code !== "CROSS_SOURCE_CONFLICT" &&
            paths.length === 1 &&
            suggestions.has(paths[0])
              ? suggestedAnswerFor(
                  paths,
                  q.status === "answered" && typeof q.answered_content === "string"
                    ? q.answered_content
                    : suggestions.get(paths[0]),
                )
              : null;
          return {
            id: q.id,
            code: q.issue_code,
            severity: q.severity,
            paths: q.canonical_paths,
            prompt: questionPrompt(q.issue_code, paths),
            status: q.status,
            impact: questionImpact(paths),
            // The control the dashboard renders (date picker, choice pills,
            // number or free text) plus the exact option strings to submit.
            answerType,
            options: options ? [...options] : [],
            // Extraction-sourced prefill, already converted to a submittable
            // answer string (null when there is no faithful representation).
            suggestedAnswer: extractedValue,
            // The persistent review includes both extraction defaults and
            // answers supplied through guided questions. Once answered, the
            // answer message is authoritative so an edit updates in place.
            reviewAnswer: answeredValue ?? extractedValue,
            // Pairs an answered question with the answer message it produced so
            // the thread can show what was asked above the answer.
            answeredMessageId: q.answered_message_id ?? null,
            contextRunId: q.context_run_id,
            createdAt: q.created_at,
          };
        }),
      };
    });
  },

  async appendExchange(ctx: Ctx & {
    proposalMongoId: string;
    idempotencyKey: string;
    content: string;
    intent: MessageIntent;
    sourceIds: string[];
    run: { runType: "proposal_context" | "proposal_draft"; runId: string; jobId: string | null } | null;
  }) {
    return withPostgresTransaction(async (c) => {
      const org = await tenant(c, ctx.organizationMongoId);
      const proposalRefId = await proposal(c, ctx.proposalMongoId, ctx.actorUserMongoId);
      const conversation = await getOrCreateConversation(c, org, proposalRefId, ctx.actorUserMongoId);
      await c.query("SELECT id FROM rfpilot.conversations WHERE id=$1 FOR UPDATE", [conversation.id]);
      const existing = await c.query<any>(
        "SELECT * FROM rfpilot.conversation_messages WHERE conversation_id=$1 AND idempotency_key=$2",
        [conversation.id, ctx.idempotencyKey],
      );
      if (existing.rows[0]) {
        const assistant = await c.query<{ id: string; job_id: string | null }>(
          `SELECT m.id,m.job_id
             FROM rfpilot.conversation_messages m
             JOIN rfpilot.ai_jobs j ON j.id=m.job_id
            WHERE m.conversation_id=$1
              AND j.job_type='conversation_chat'
              AND j.input_reference=$2
            LIMIT 1`,
          [conversation.id, existing.rows[0].id],
        );
        return {
          created: false,
          message: messagePayload(existing.rows[0], []),
          assistantMessageId: assistant.rows[0]?.id ?? null,
          jobId: assistant.rows[0]?.job_id ?? null,
          conversationId: conversation.id,
          organizationId: org,
        };
      }
      if (ctx.sourceIds.length) {
        const sources = await c.query<{ id: string }>(
          "SELECT id FROM rfpilot.document_sources WHERE id=ANY($1::uuid[]) AND organization_id=$2 AND proposal_reference_id=$3 AND deleted_at IS NULL",
          [ctx.sourceIds, org, proposalRefId],
        );
        if (sources.rows.length !== ctx.sourceIds.length)
          throw new ConversationError("INVALID_MESSAGE_SOURCES", "A selected source does not belong to this proposal.", 404);
      }
      const count = await c.query<{ n: number }>("SELECT message_count n FROM rfpilot.conversations WHERE id=$1", [conversation.id]);
      let ordinal = Number(count.rows[0]?.n ?? 0);
      const insertMessage = async (row: { role: string; kind: string; content: string; intent?: string | null; run?: typeof ctx.run; jobId?: string | null; status?: string; idempotencyKey?: string | null }) => {
        ordinal += 1;
        const id = uuidv7();
        await c.query(
          `INSERT INTO rfpilot.conversation_messages(id,organization_id,conversation_id,ordinal,role,kind,content,intent,run_type,run_id,job_id,status,idempotency_key,actor_external_user_id)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [id, org, conversation.id, ordinal, row.role, row.kind, row.content, row.intent ?? null, row.run?.runType ?? null, row.run?.runId ?? null, row.jobId ?? row.run?.jobId ?? null, row.status ?? "complete", row.idempotencyKey ?? null, ctx.actorUserMongoId],
        );
        return id;
      };
      const userKind = ctx.intent === "chat" ? "note" : "action_request";
      const userMessageId = await insertMessage({ role: "user", kind: userKind, content: ctx.content, intent: ctx.intent, idempotencyKey: ctx.idempotencyKey });
      for (const sourceId of ctx.sourceIds)
        await c.query(
          "INSERT INTO rfpilot.conversation_message_attachments(id,organization_id,message_id,source_id) VALUES($1,$2,$3,$4) ON CONFLICT(message_id,source_id) DO NOTHING",
          [uuidv7(), org, userMessageId, sourceId],
        );
      let assistantMessageId: string | null = null;
      let jobId: string | null = null;
      if (ctx.run)
        assistantMessageId = await insertMessage({ role: "assistant", kind: "run_result", content: runStatusMessage(ctx.run.runType, "queued"), run: ctx.run, status: "pending" });
      else if (ctx.intent === "chat") {
        // The generation ID exists before any provider call and is linked from
        // both the placeholder and the outbox event. This transaction is the
        // source of truth; Redis is only a delivery mechanism.
        jobId = uuidv7();
        assistantMessageId = await insertMessage({
          role: "assistant",
          kind: "status",
          content: "The assistant is preparing a response.",
          jobId,
          status: "pending",
        });
        const jobKey = `conversation_chat:${conversation.id}:${ctx.idempotencyKey}`;
        await c.query(
          `INSERT INTO rfpilot.ai_jobs(
             id,organization_id,proposal_reference_id,job_type,status,
             idempotency_key,input_reference,input_version,max_attempts,
             correlation_id,initiator_external_user_id
           ) VALUES($1,$2,$3,'conversation_chat','queued',$4,$5,'conversation-chat.v1',2,$6,$7)`,
          [jobId, org, proposalRefId, jobKey, userMessageId, ctx.correlationId, ctx.actorUserMongoId],
        );
        const payload = {
          jobId,
          organizationMongoId: ctx.organizationMongoId,
          actorUserMongoId: ctx.actorUserMongoId,
          jobType: "conversation_chat",
          inputReference: userMessageId,
          inputVersion: "conversation-chat.v1",
          correlationId: ctx.correlationId,
        };
        await c.query(
          `INSERT INTO rfpilot.outbox_events(
             id,organization_id,aggregate_type,aggregate_id,event_type,
             idempotency_key,payload
           ) VALUES($1,$2,'ai_job',$3,'job.queued',$4,$5::jsonb)`,
          [uuidv7(), org, jobId, `job.queued:${jobId}:1`, JSON.stringify(payload)],
        );
      }
      await c.query("UPDATE rfpilot.conversations SET message_count=$2,updated_at=now() WHERE id=$1", [conversation.id, ordinal]);
      await audit(c, org, ctx.actorUserMongoId, "conversation_message_created", "conversation", conversation.id, ctx.correlationId, { intent: ctx.intent, runType: ctx.run?.runType ?? (ctx.intent === "chat" ? "conversation_chat" : null), jobId });
      const message = await c.query<any>("SELECT * FROM rfpilot.conversation_messages WHERE id=$1", [userMessageId]);
      return { created: true, message: messagePayload(message.rows[0], []), assistantMessageId, jobId, conversationId: conversation.id, organizationId: org };
    });
  },

  async readChatJob(ctx: Ctx & { jobId: string; userMessageId: string }) {
    return withPostgresTransaction(async (c) => {
      const organizationId = await tenant(c, ctx.organizationMongoId);
      const row = await c.query<{ assistant_message_id: string; status: string; proposal_mongo_id: string }>(
        `SELECT m.id assistant_message_id,m.status,p.external_mongo_id proposal_mongo_id
           FROM rfpilot.conversation_messages m
           JOIN rfpilot.conversations conversation ON conversation.id=m.conversation_id
           JOIN rfpilot.ai_jobs j ON j.id=m.job_id
           JOIN rfpilot.proposal_references p ON p.id=j.proposal_reference_id
          WHERE j.id=$1
            AND j.job_type='conversation_chat'
            AND j.input_reference=$2
            AND conversation.owner_external_user_id=$3
            AND m.role='assistant'`,
        [ctx.jobId, ctx.userMessageId, ctx.actorUserMongoId],
      );
      if (!row.rows[0]) throw new ConversationError("CHAT_JOB_NOT_FOUND", "Conversation reply job was not found.", 404);
      return {
        organizationId,
        proposalMongoId: row.rows[0].proposal_mongo_id,
        assistantMessageId: row.rows[0].assistant_message_id,
        status: row.rows[0].status,
      };
    });
  },

  async completeChatJob(ctx: Ctx & { jobId: string; content: string; actions?: string[] }) {
    return withPostgresTransaction(async (c) => {
      await tenant(c, ctx.organizationMongoId);
      const updated = await c.query<{ id: string }>(
        `UPDATE rfpilot.conversation_messages m
            SET status='complete',content=$3,actions=$4::jsonb,updated_at=now()
           FROM rfpilot.conversations conversation,rfpilot.ai_jobs j
          WHERE m.job_id=$1
            AND m.conversation_id=conversation.id
            AND j.id=m.job_id
            AND j.job_type='conversation_chat'
            AND conversation.owner_external_user_id=$2
            AND m.role='assistant'
            AND m.status IN ('pending','complete')
          RETURNING m.id`,
        [ctx.jobId, ctx.actorUserMongoId, ctx.content.slice(0, 4000), JSON.stringify(ctx.actions ?? [])],
      );
      if (!updated.rows[0]) throw new ConversationError("CHAT_JOB_NOT_FOUND", "Conversation reply job was not found.", 404);
      await c.query(
        `UPDATE rfpilot.conversations conversation
            SET updated_at=now()
           FROM rfpilot.conversation_messages m
          WHERE m.id=$1 AND conversation.id=m.conversation_id`,
        [updated.rows[0].id],
      );
      return { id: updated.rows[0].id };
    });
  },

  async failChatJob(ctx: Ctx & { jobId: string; errorCode: string }) {
    return withPostgresTransaction(async (c) => {
      await tenant(c, ctx.organizationMongoId);
      await c.query(
        `UPDATE rfpilot.conversation_messages
            SET status='failed',
                content='The assistant could not complete this response. Please try again.',
                actions='[]'::jsonb,
                updated_at=now()
          WHERE job_id=$1 AND role='assistant' AND status='pending'`,
        [ctx.jobId],
      );
      safeLog("warn", "conversation_chat_failed", {
        jobId: ctx.jobId,
        correlationId: ctx.correlationId,
        errorCode: ctx.errorCode,
        outcome: "failed",
      });
    });
  },

  // Direct assistant turn with no backing run (e.g. the live chat reply).
  async appendAssistantMessage(ctx: Ctx & { proposalMongoId: string; content: string; actions?: string[] }) {
    return withPostgresTransaction(async (c) => {
      const org = await tenant(c, ctx.organizationMongoId);
      const proposalRefId = await proposal(c, ctx.proposalMongoId, ctx.actorUserMongoId);
      const conversation = await getOrCreateConversation(c, org, proposalRefId, ctx.actorUserMongoId);
      await c.query("SELECT id FROM rfpilot.conversations WHERE id=$1 FOR UPDATE", [conversation.id]);
      const count = await c.query<{ n: number }>("SELECT message_count n FROM rfpilot.conversations WHERE id=$1", [conversation.id]);
      const ordinal = Number(count.rows[0]?.n ?? 0) + 1;
      const id = uuidv7();
      await c.query(
        `INSERT INTO rfpilot.conversation_messages(id,organization_id,conversation_id,ordinal,role,kind,content,actions,status,actor_external_user_id)
         VALUES($1,$2,$3,$4,'assistant','status',$5,$6::jsonb,'complete',$7)`,
        [id, org, conversation.id, ordinal, ctx.content.slice(0, 4000), JSON.stringify(ctx.actions ?? []), ctx.actorUserMongoId],
      );
      await c.query("UPDATE rfpilot.conversations SET message_count=$2,updated_at=now() WHERE id=$1", [conversation.id, ordinal]);
      return { id, ordinal };
    });
  },

  // A rich typed/voice turn is extracted through the same source pipeline as
  // TXT/PDF/DOC uploads. Once safe empty fields are applied, add one calm,
  // idempotent confirmation so the proposal UI refreshes and the planner knows
  // their message did more than become chat history.
  async appendAutoAppliedFieldsSummary(ctx: Ctx & {
    proposalMongoId: string;
    runId: string;
    fieldCount: number;
  }) {
    return withPostgresTransaction(async (c) => {
      const org = await tenant(c, ctx.organizationMongoId);
      const proposalRefId = await proposal(c, ctx.proposalMongoId, ctx.actorUserMongoId);
      const conversation = await getOrCreateConversation(c, org, proposalRefId, ctx.actorUserMongoId);
      await c.query("SELECT id FROM rfpilot.conversations WHERE id=$1 FOR UPDATE", [conversation.id]);
      const key = `conversation-auto-apply:${ctx.runId}`;
      const existing = await c.query<{ id: string; ordinal: number }>(
        "SELECT id,ordinal FROM rfpilot.conversation_messages WHERE conversation_id=$1 AND idempotency_key=$2",
        [conversation.id, key],
      );
      if (existing.rows[0]) return { ...existing.rows[0], created: false };

      const count = await c.query<{ n: number }>(
        "SELECT message_count n FROM rfpilot.conversations WHERE id=$1",
        [conversation.id],
      );
      const ordinal = Number(count.rows[0]?.n ?? 0) + 1;
      const id = uuidv7();
      const noun = ctx.fieldCount === 1 ? "detail" : "details";
      const content = `I found and added ${ctx.fieldCount} proposal ${noun} from your message. Existing proposal values were kept unchanged. I’ll ask only about anything still missing or unclear.`;
      await c.query(
        `INSERT INTO rfpilot.conversation_messages(
           id,organization_id,conversation_id,ordinal,role,kind,content,status,
           idempotency_key,actor_external_user_id
         ) VALUES($1,$2,$3,$4,'assistant','status',$5,'complete',$6,$7)`,
        [id, org, conversation.id, ordinal, content, key, ctx.actorUserMongoId],
      );
      await c.query(
        "UPDATE rfpilot.conversations SET message_count=$2,updated_at=now() WHERE id=$1",
        [conversation.id, ordinal],
      );
      await audit(
        c,
        org,
        ctx.actorUserMongoId,
        "conversation_auto_apply_summary_created",
        "proposal_context_run",
        ctx.runId,
        ctx.correlationId,
        { fieldCount: ctx.fieldCount },
      );
      return { id, ordinal, created: true };
    });
  },

  // The spreadsheet workflow belongs directly after the room-count question,
  // not after the entire intake. Append it once when that specific question is
  // answered or skipped. Explicit user requests are still handled immediately
  // by chatReply.ts.
  async appendRoomScheduleSuggestionWhenReady(ctx: Ctx & { proposalMongoId: string }) {
    return withPostgresTransaction(async (c) => {
      const org = await tenant(c, ctx.organizationMongoId);
      const proposalRefId = await proposal(c, ctx.proposalMongoId, ctx.actorUserMongoId);
      const conversation = await getOrCreateConversation(c, org, proposalRefId, ctx.actorUserMongoId);
      await c.query("SELECT id FROM rfpilot.conversations WHERE id=$1 FOR UPDATE", [conversation.id]);
      const roomQuestion = await c.query<{ id: string }>(
        `SELECT id FROM rfpilot.clarification_questions
          WHERE proposal_reference_id=$1
            AND status IN ('answered','dismissed')
            AND canonical_paths @> $2::jsonb
          LIMIT 1`,
        [proposalRefId, JSON.stringify(["/content/venueSchedule/numberOfEventRooms"])],
      );
      if (!roomQuestion.rows[0]) return { created: false, reason: "room_question_open" };
      const existing = await c.query<{ id: string }>(
        `SELECT id FROM rfpilot.conversation_messages
          WHERE conversation_id=$1 AND actions @> '["download_room_schedule_template"]'::jsonb
          LIMIT 1`,
        [conversation.id],
      );
      if (existing.rows[0]) return { created: false, reason: "already_suggested" };
      const count = await c.query<{ n: number }>("SELECT message_count n FROM rfpilot.conversations WHERE id=$1", [conversation.id]);
      const ordinal = Number(count.rows[0]?.n ?? 0) + 1;
      const id = uuidv7();
      await c.query(
        `INSERT INTO rfpilot.conversation_messages(id,organization_id,conversation_id,ordinal,role,kind,content,actions,status,actor_external_user_id)
         VALUES($1,$2,$3,$4,'assistant','status',$5,$6::jsonb,'complete',$7)`,
        [id, org, conversation.id, ordinal, ROOM_SCHEDULE_GUIDANCE_MESSAGE, JSON.stringify(ROOM_SCHEDULE_ASSISTANT_ACTIONS), ctx.actorUserMongoId],
      );
      await c.query("UPDATE rfpilot.conversations SET message_count=$2,updated_at=now() WHERE id=$1", [conversation.id, ordinal]);
      return { created: true, id };
    });
  },

  // Lightweight lookup used before answering so a single-field question's
  // answer can also be written into the proposal (human data entry).
  async readQuestion(ctx: Ctx & { proposalMongoId: string; questionId: string }) {
    return withPostgresTransaction(async (c) => {
      await tenant(c, ctx.organizationMongoId);
      const proposalRefId = await proposal(c, ctx.proposalMongoId, ctx.actorUserMongoId);
      const question = await c.query<{ id: string; issue_code: string; canonical_paths: string[]; status: string; answered_message_id: string | null }>(
        `SELECT q.id,q.issue_code,q.canonical_paths,q.status,q.answered_message_id
           FROM rfpilot.clarification_questions q
           LEFT JOIN rfpilot.proposal_context_runs cr ON cr.id=q.context_run_id
           LEFT JOIN rfpilot.ai_jobs cj ON cj.id=cr.job_id AND cj.input_version=$3
          WHERE q.id=$1 AND q.proposal_reference_id=$2
            AND (q.context_run_id IS NULL OR cj.id IS NOT NULL)`,
        [ctx.questionId, proposalRefId, PROPOSAL_CONTEXT_INPUT_VERSION],
      );
      if (!question.rows[0]) throw new ConversationError("QUESTION_NOT_FOUND", "Clarification question was not found.", 404);
      const row = question.rows[0];
      const paths = Array.isArray(row.canonical_paths) ? row.canonical_paths : [];
      if (paths.some(isRetiredProposalWorkflowPath))
        throw new ConversationError("QUESTION_NOT_FOUND", "Clarification question was not found.", 404);
      return { id: row.id, code: row.issue_code, paths, status: row.status, answeredMessageId: row.answered_message_id };
    });
  },

  async updateQuestion(ctx: Ctx & { proposalMongoId: string; questionId: string; status: "answered" | "dismissed"; answer: string; appliedPath?: string | null; appliedPaths?: string[] }) {
    return withPostgresTransaction(async (c) => {
      const org = await tenant(c, ctx.organizationMongoId);
      const proposalRefId = await proposal(c, ctx.proposalMongoId, ctx.actorUserMongoId);
      const question = await c.query<any>(
        `SELECT q.* FROM rfpilot.clarification_questions q
           LEFT JOIN rfpilot.proposal_context_runs cr ON cr.id=q.context_run_id
           LEFT JOIN rfpilot.ai_jobs cj ON cj.id=cr.job_id AND cj.input_version=$3
          WHERE q.id=$1 AND q.proposal_reference_id=$2
            AND (q.context_run_id IS NULL OR cj.id IS NOT NULL)
          FOR UPDATE OF q`,
        [ctx.questionId, proposalRefId, PROPOSAL_CONTEXT_INPUT_VERSION],
      );
      if (!question.rows[0]) throw new ConversationError("QUESTION_NOT_FOUND", "Clarification question was not found.", 404);
      const row = question.rows[0];
      const questionPaths = Array.isArray(row.canonical_paths) ? row.canonical_paths : [];
      if (questionPaths.some(isRetiredProposalWorkflowPath))
        throw new ConversationError("QUESTION_NOT_FOUND", "Clarification question was not found.", 404);
      // A single-field answer is written to Mongo immediately before this
      // transaction. The live snapshot synchronizer can observe that value and
      // mark the question superseded in the narrow gap between those writes.
      // Treat that state as this request's successful continuation when the
      // applied path is exactly one of the question's canonical paths.
      const appliedPaths = ctx.appliedPaths?.length ? ctx.appliedPaths : ctx.appliedPath ? [ctx.appliedPath] : [];
      const supersededByThisAnswer = row.status === "superseded"
        && ctx.status === "answered"
        && appliedPaths.length > 0
        && appliedPaths.every((path) => questionPaths.includes(path));
      const revisingAnswer = row.status === "answered"
        && ctx.status === "answered"
        && appliedPaths.length > 0
        && appliedPaths.every((path) => questionPaths.includes(path));
      if (row.status !== "open" && !supersededByThisAnswer && !revisingAnswer)
        throw new ConversationError("QUESTION_NOT_OPEN", "This question has already been resolved.", 409);
      let answeredMessageId: string | null = null;
      if (ctx.status === "answered") {
        const conversation = await getOrCreateConversation(c, org, proposalRefId, ctx.actorUserMongoId);
        await c.query("SELECT id FROM rfpilot.conversations WHERE id=$1 FOR UPDATE", [conversation.id]);
        if ((revisingAnswer || supersededByThisAnswer) && row.answered_message_id) {
          answeredMessageId = row.answered_message_id;
          await c.query(
            "UPDATE rfpilot.conversation_messages SET content=$2 WHERE id=$1 AND conversation_id=$3",
            [answeredMessageId, ctx.answer, conversation.id],
          );
          await c.query(
            "UPDATE rfpilot.conversations SET updated_at=now() WHERE id=$1",
            [conversation.id],
          );
        } else {
          const count = await c.query<{ n: number }>("SELECT message_count n FROM rfpilot.conversations WHERE id=$1", [conversation.id]);
          const ordinal = Number(count.rows[0]?.n ?? 0) + 1;
          answeredMessageId = uuidv7();
          await c.query(
            `INSERT INTO rfpilot.conversation_messages(id,organization_id,conversation_id,ordinal,role,kind,content,intent,status,actor_external_user_id)
             VALUES($1,$2,$3,$4,'user','question_answer',$5,'chat','complete',$6)`,
            [answeredMessageId, org, conversation.id, ordinal, ctx.answer, ctx.actorUserMongoId],
          );
          await c.query("UPDATE rfpilot.conversations SET message_count=$2,updated_at=now() WHERE id=$1", [conversation.id, ordinal]);
        }
      }
      await c.query(
        "UPDATE rfpilot.clarification_questions SET status=$2,answered_message_id=$3,answered_by_external_user_id=$4,updated_at=now() WHERE id=$1",
        [ctx.questionId, ctx.status, answeredMessageId, ctx.actorUserMongoId],
      );
      await audit(c, org, ctx.actorUserMongoId, "clarification_question_updated", "clarification_question", ctx.questionId, ctx.correlationId, { outcome: ctx.status, appliedPath: ctx.appliedPath ?? null, appliedPaths });
      return { id: ctx.questionId, status: ctx.status, answeredMessageId };
    });
  },

  // Lightweight change signal for the SSE stream: materializes finished runs,
  // then reports counters the client can diff to decide when to refetch.
  async snapshot(ctx: Ctx & { proposalMongoId: string }) {
    return withPostgresTransaction(async (c) => {
      const org = await tenant(c, ctx.organizationMongoId);
      const proposalRefId = await proposal(c, ctx.proposalMongoId, ctx.actorUserMongoId);
      const conversation = await getOrCreateConversation(c, org, proposalRefId, ctx.actorUserMongoId);
      await materializeRuns(c, conversation.id);
      await materializeChatJobs(c, conversation.id);
      await syncQuestions(c, org, proposalRefId, conversation.id);
      // Key questions must also appear when there are no sources at all, so a
      // proposal started by conversation still gets asked what matters.
      await syncFieldGapQuestions(c, org, proposalRefId, conversation.id, {
        organizationMongoId: ctx.organizationMongoId,
        actorUserMongoId: ctx.actorUserMongoId,
        proposalMongoId: ctx.proposalMongoId,
      });
      await reconcileQuestionDuplicates(c, proposalRefId, PROPOSAL_CONTEXT_INPUT_VERSION);
      const [pending, open, messageCount] = await Promise.all([
        activeMessageCount(c, conversation.id, true),
        activeQuestionCount(c, proposalRefId, "open"),
        activeMessageCount(c, conversation.id),
      ]);
      const count = await c.query<{ n: number; updated_at: string }>(
        "SELECT message_count n,updated_at FROM rfpilot.conversations WHERE id=$1",
        [conversation.id],
      );
      return {
        conversationId: conversation.id,
        messageCount,
        pendingMessages: pending,
        openQuestions: open,
        updatedAt: count.rows[0]?.updated_at ?? null,
      };
    });
  },
};
