import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { flowDetail, flowSummary } from "./flow.ts";

export const rpc = defineRpc({
  name: "board.call",
  input: z.object({
    op: z.enum([
      "project.list",
      "project.create",
      "project.show",
      "project.edit",
      "board.modelPolicy",
      "board.modelCatalog",
      "board.editModels",
      "project.delete",
      "project.archive",
      "project.restore",
      "board.kanban",
      "board.counts",
      "task.cleanupRetry",
      "task.list",
      "task.show",
      "task.create",
      "task.edit",
      "task.cleanupPreview",
      "task.cleanup",
      "task.delete",
      "task.depend",
      "task.assign",
      "task.ready",
      "task.hold",
      "task.resume",
      "task.finish",
      "run.list",
      "run.show",
      "run.start",
      "run.submit",
      "run.review",
      "run.resume",
      "run.requestCompletion",
      "run.verifyCompletion",
      "decision.resume",
      "decision.list",
      "decision.answer",
      "decision.retry",
    ]),
    args: z.record(
      z.string(),
      z.union([z.string(), z.array(z.string()), z.number()]),
    ),
  }),
  output: z.json(),
});

export const stages = {
  todo: "할 일",
  planning: "기획 중",
  ready: "실행 대기",
  running: "진행 중",
  review: "검토",
  awaiting: "사용자 판단 대기",
  done: "완료",
};
// Agents do not work on the first four, so the sidebar shows them first.
export const waitingStages = ["review", "awaiting", "ready", "todo"] as const;
export const workingStages = ["planning", "running"] as const;
export const boardCounts = z.object({
  stages: z.object(Object.fromEntries(
    [...waitingStages, ...workingStages].map((key) => [key, z.number().int().nonnegative()]),
  ) as Record<(typeof waitingStages | typeof workingStages)[number], z.ZodNumber>),
  total: z.number().int().nonnegative(),
});
export const pickFolder = defineRpc({
  name: "folder.pick",
  input: z.object({ kind: z.enum(["project", "work"]), path: z.string() }),
  output: z.string(),
});
export const folderResult = defineRpc({
  name: "folder.result",
  input: z.object({ id: z.string() }),
  output: z.array(z.string()).nullable(),
});
export const project = z.object({
  id: z.string(),
  title: z.string(),
  cwd: z.string().nullable(),
  work_paths: z.array(z.string()),
});
export const grades = ["", "A", "B", "C", "D"] as const;
export const assignedPo = z.discriminatedUnion("status", [
  z.object({ status: z.literal("unassigned") }),
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("recorded"), source: z.enum(["own", "parent"]),
    chat_url: z.string(), agent_id: z.string().nullable() }),
]);
export const card = z.object({
  id: z.string(),
  project_id: z.string(),
  parent_id: z.string().nullable(),
  title: z.string(),
  status: z.enum(["todo", "planning", "ready", "running", "review", "awaiting", "done"]),
  revision: z.number(),
  why: z.string(),
  what: z.string(),
  spec: z.string(),
  decisions: z.string(),
  instruction: z.string(),
  acceptance: z.string(),
  completion_kind: z.enum(["", "development", "result"]).default(""),
  grade: z.enum(grades).default(""),
  links: z.array(z.string()),
  after: z.array(z.string()),
  owner: z.string().nullable(),
  assigned_po: assignedPo.optional(),
  // Present when a main session works this card instead of a PO.
  flow: flowSummary.nullish(),
});
const selection = z.object({ cell: z.string(), default: z.string(), selected: z.string(), selector: z.string(),
  reason: z.string(), policy_revision: z.number(), task_revision: z.number() });
export const run = z.object({
  id: z.string(),
  mode: z.string(),
  state: z.string(),
  agent_id: z.string().nullable(),
  batch_id: z.string().nullable(),
  result: z.string().nullable(),
  evidence: z.string().nullable(),
  review_note: z.string().nullable(),
  links: z.array(z.string()),
  snapshot: z.object({ task: card, model_selection: selection.optional(), review_selection: selection.optional() }).passthrough(),
  deliveries: z.array(
    z.object({ previous_attempts: z.array(z.object({ message_id: z.string(), selection, error: z.string() })).optional(),
      id: z.string(), kind: z.string(), phase: z.string(), error: z.string().nullable(),
      model_selection: selection.optional(), model_evidence: z.object({ level: z.string(), observed_at: z.string(),
        confirmed: z.string().nullable(), requested: z.string(), agent_id: z.string(), message_id: z.string(), turn_id: z.string().optional() }).nullish() }),
  ),
});
const decisionSummary = z.object({
  context: z.object({ review_summary: z.string().optional() }),
  id: z.string(), question: z.string(), impact: z.string(), options: z.array(z.string()), answer: z.string().nullable(),
});
export const kanban = z.object({
  projects: project.array(),
  cards: card.array(),
  visible_roots: z.array(z.string()),
});
const cleanupResource = z.object({
  id: z.string(), kind: z.enum(["session", "worktree"]), resource: z.string(),
  state: z.enum(["waiting", "success", "preserved", "failed"]), reason: z.string().nullable(),
});
export const detail = card.extend({
  flow: flowDetail.nullish(),
  // A main session works this card, its parent or a child, so legacy execution is unavailable.
  session_family: z.boolean().default(false),
  cleanup_resources: cleanupResource.array().default([]),
  waiting_for_model: z.boolean().optional(),
  can_cleanup: z.boolean().optional(),
  completion: z.object({
    run_id: z.string(), decision: decisionSummary.nullable(), completed_at: z.string().nullable(),
    error: z.string().nullable(), pr_urls: z.array(z.string()).nullable(), proof: z.json().nullable(),
  }).nullish(),
  can_start_manual: z.boolean().optional(),
  children: z.array(card),
  runs: z.array(run),
});
export type Card = z.infer<typeof card>;
export type Detail = z.infer<typeof detail>;

export const cleanupCandidates = z.array(z.object({
  path: z.string(), shared: z.array(z.object({ id: z.string(), title: z.string() })),
}));

export const userDecision = z.object({
  id: z.string(),
  context: z.object({
    project_id: z.string(),
    project_title: z.string(),
    task_id: z.string(),
    task_title: z.string(),
    task_revision: z.number(),
    superseded_by: z.string().optional(),
    review_summary: z.string().optional(),
    reason: z.string().optional(),
    detail: z.string().optional(),
    main_session: z.boolean().optional(),
    run_id: z.string().nullable(),
  }),
  question: z.string(),
  impact: z.string(),
  options: z.array(z.string()),
  recommendation: z.string(),
  po_chat_url: z.string().nullish(),
  answer: z.string().nullable(),
  delivery: z.enum(["queued", "failed", "delivered", "local"]).nullable(),
  delivery_error: z.string().nullable(),
});
