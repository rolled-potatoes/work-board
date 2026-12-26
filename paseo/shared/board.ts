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
      "project.delete",
      "project.archive",
      "project.restore",
      "board.kanban",
      "board.counts",
      "board.chats",
      "board.modelPolicy",
      "board.modelCatalog",
      "board.editModels",
      "task.list",
      "task.show",
      "task.create",
      "task.edit",
      "task.delete",
      "task.depend",
      "task.hold",
      "task.resume",
      "task.finish",
      "decision.list",
      "decision.answer",
      "decision.retry",
      "decision.close",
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
  running: "진행 중",
  awaiting: "내 확인 필요",
  done: "완료",
};
// The sidebar shows what waits for the user first.
export const openStages = ["awaiting", "running", "todo"] as const;
export const boardCounts = z.object({
  stages: z.object(Object.fromEntries(
    openStages.map((key) => [key, z.number().int().nonnegative()]),
  ) as Record<(typeof openStages)[number], z.ZodNumber>),
  total: z.number().int().nonnegative(),
});
// A conversation and a card it belongs to. A conversation can belong to several cards.
export const chatCard = z.object({
  chat_url: z.string(),
  task_id: z.string(),
  title: z.string(),
  status: z.enum(["todo", "running", "awaiting", "done"]),
  project_title: z.string(),
  archived: z.boolean(),
  current: z.boolean(),
  step: z.string().nullable(),
  next: z.string().nullable(),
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
export const kanbanCard = z.object({
  id: z.string(),
  project_id: z.string(),
  parent_id: z.string().nullable(),
  title: z.string(),
  status: z.enum(["todo", "running", "awaiting", "done"]),
  revision: z.number(),
  grade: z.enum(grades).default(""),
  after: z.array(z.string()),
  // Present once a main session has taken the card.
  flow: flowSummary.nullish(),
});
export const card = kanbanCard.extend({
  why: z.string(),
  what: z.string(),
  spec: z.string(),
  decisions: z.string(),
  instruction: z.string(),
  acceptance: z.string(),
  links: z.array(z.string()),
});
// Results of runs that earlier builds executed. Read only.
const earlierRun = z.object({
  id: z.string(), mode: z.string(), state: z.string(), agent_id: z.string().nullable(),
  result: z.string().nullable(), evidence: z.string().nullable(), review_note: z.string().nullable(),
  links: z.array(z.string()), created_at: z.string(),
});
export const kanban = z.object({
  projects: project.array(),
  cards: kanbanCard.array(),
  visible_roots: z.array(z.string()),
});
export const detail = card.extend({
  flow: flowDetail.nullish(),
  children: z.array(card),
  runs: z.array(earlierRun),
  completion: z.object({
    completed_at: z.string().nullable(), pr_urls: z.array(z.string()), proof: z.json().nullable(),
  }).nullable(),
  questions: z.array(z.object({
    id: z.string(), question: z.string(), answer: z.string().nullable(),
    context: z.object({
      reason: z.string().optional(), superseded_by: z.string().optional(),
      closed: z.object({ reason: z.string(), at: z.string() }).optional(),
    }),
  })),
});
export type KanbanCard = z.infer<typeof kanbanCard>;
export type Card = z.infer<typeof card>;
export type Detail = z.infer<typeof detail>;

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
    // Closed without sending anything to the session.
    closed: z.object({ reason: z.string(), at: z.string() }).optional(),
  }),
  question: z.string(),
  impact: z.string(),
  options: z.array(z.string()),
  recommendation: z.string(),
  po_chat_url: z.string().nullish(),
  answer: z.string().nullable(),
  delivery: z.enum(["queued", "failed", "delivered", "local"]).nullable(),
  delivery_error: z.string().nullable(),
  delivered_at: z.string().nullish(),
});
