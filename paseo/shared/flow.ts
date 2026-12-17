import { z } from "zod";

const session = z.object({ chat_url: z.string(), started_at: z.string() });
export const flowSummary = z.object({
  session: session.nullable(),
  report: z.object({ playbook: z.string(), step: z.string(), next: z.string(), created_at: z.string() }).nullable(),
  hold: z.object({ reason: z.string(), held_at: z.string() }).nullable(),
  last_at: z.string().nullable(),
  delivery_error: z.string().nullable(),
});
export const flowDetail = flowSummary.extend({
  sessions: session.extend({ ended_at: z.string().nullable() }).array(),
  reports: z.object({
    id: z.string(), playbook: z.string(), step: z.string(), done: z.string(), evidence: z.string(),
    remaining: z.string(), next: z.string(), created_at: z.string(),
  }).array(),
});
export type Flow = z.infer<typeof flowSummary>;

/** What Paseo says about the main session. `unknown` means it could not be read. */
export type SessionState = "working" | "idle" | "error" | "ended" | "unknown";

export const reportLimit = 30 * 60_000;
// A turn that has just ended or is about to start is not a stopped session.
export const idleGrace = 2 * 60_000;

export function sessionState(agent: {
  status: string; archivedAt?: string | null; activeTurn?: unknown;
  pendingPermissions?: readonly unknown[]; backgroundWork?: { count: number } | null;
} | null | undefined): SessionState {
  if (!agent) return "unknown";
  if (agent.archivedAt) return "ended";
  // Paseo unloads a resting session and reports it as closed. It continues when it gets a message.
  if (agent.status === "closed") return "idle";
  if (agent.status === "error") return "error";
  if (agent.status !== "idle" || agent.activeTurn || agent.backgroundWork?.count) return "working";
  return "idle";
}

export function flowAlerts(flow: Flow, status: string, state: SessionState | undefined, now: number): string[] {
  const alerts: string[] = [];
  if (flow.delivery_error) alerts.push("답변을 세션에 전달하지 못했습니다");
  if (!flow.session || flow.hold || status === "done") return alerts;
  if (state === "ended") alerts.push("메인 세션이 보관됐습니다");
  if (state === "error") alerts.push("메인 세션이 오류로 멈췄습니다");
  if (status !== "running") return alerts;
  const quiet = flow.last_at ? now - Date.parse(flow.last_at) : 0;
  if (state === "idle" && quiet >= idleGrace) alerts.push("메인 세션이 질문이나 완료 보고 없이 멈춰 있습니다");
  else if (state !== "ended" && state !== "error" && quiet >= reportLimit) alerts.push(`마지막 기록이 ${ago(flow.last_at!, now)}입니다`);
  return alerts;
}

export function ago(at: string, now: number) {
  const minutes = Math.max(0, Math.floor((now - Date.parse(at)) / 60_000));
  if (minutes < 1) return "방금";
  if (minutes < 60) return `${minutes}분 전`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}시간 전`;
  return `${Math.floor(minutes / (24 * 60))}일 전`;
}
