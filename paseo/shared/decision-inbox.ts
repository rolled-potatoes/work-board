import type { userDecision } from "./board";
import { permissionKey, type Pending } from "./permissions.ts";

export type Decision = typeof userDecision._output;

export function isPendingQuestion(item: Pick<Decision, "answer"> & { context: Pick<Decision["context"], "superseded_by" | "closed"> }) {
  return item.answer === null && !item.context.superseded_by && !item.context.closed;
}

export function decisionDestination(url: Decision["po_chat_url"]) {
  const address = /^paseo:\/\/h\/([A-Za-z0-9_.~-]+)\/agent\/([A-Za-z0-9_.~-]+)$/.exec(url ?? "");
  if (!address || address[0] !== url) return;
  return { serverId: address[1], agentId: address[2], focusHost: true };
}

type Sources = {
  questions: () => Promise<Decision[]>;
  permissions: () => Promise<Pending[]>;
};

type Snapshot = {
  questions?: Decision[];
  permissions?: Pending[];
  questionError: string;
  permissionError: string;
  count?: number;
};

export function inboxIndicator({ count, questionError, permissionError }: Snapshot) {
  if (questionError || permissionError)
    return count === undefined ? "갱신 지연" : `갱신 지연 · 마지막 ${count}건`;
  if (count === undefined) return "확인 중";
  return count > 0 ? count : null;
}

export function createInbox(sources: Sources) {
  let state: Snapshot = { questionError: "", permissionError: "" };
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout>;
  let generation = 0;

  function publish(next: Snapshot) {
    if (!next.questionError && !next.permissionError && next.questions && next.permissions) {
      next.count = next.questions.filter(isPendingQuestion).length + next.permissions.length;
    }
    state = next;
    for (const listener of listeners) listener();
  }

  async function refresh() {
    clearTimeout(timer);
    if (!listeners.size) return;
    const version = ++generation;
    const [q, p] = await Promise.allSettled([sources.questions(), sources.permissions()]);
    if (version !== generation) return;
    const questions = q.status === "fulfilled"
      ? Array.from(new Map(q.value.map(item => [item.id, item])).values()) : state.questions;
    const permissions = p.status === "fulfilled" ? p.value : state.permissions;
    publish({ ...state, questions, permissions,
      questionError: q.status === "rejected" ? "질문을 조회하지 못했습니다. " + String(q.reason) : "",
      permissionError: p.status === "rejected" ? "권한 요청을 조회하지 못했습니다. " + String(p.reason) : "",
    });
    if (version === generation) timer = setTimeout(refresh, 4000);
  }

  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) void refresh();
      return () => {
        listeners.delete(listener);
        if (!listeners.size) { generation++; clearTimeout(timer); }
      };
    },
    applyQuestion(item: Decision) {
      publish({ ...state, questions: state.questions?.map(row => row.id === item.id ? item : row) });
    },
    applyPermission(shown: Pending, current?: Pending) {
      const key = permissionKey(shown);
      publish({ ...state, permissions: state.permissions?.flatMap(row =>
        permissionKey(row) !== key ? [row] : current ? [current] : []) });
    },
    refresh,
  };
}

export type Inbox = ReturnType<typeof createInbox>;
