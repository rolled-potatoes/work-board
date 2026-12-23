import type { chatCard, userDecision } from "./board";
import { isPendingQuestion } from "./decision-inbox.ts";
import { createPoll } from "./poll.ts";
import { newRequestId } from "./stage-focus.ts";

export type ChatCard = typeof chatCard._output;
type Decision = typeof userDecision._output;

export const createChatCards = (source: () => Promise<ChatCard[]>) => createPoll(source);
export type ChatCards = ReturnType<typeof createChatCards>;

export const chatUrl = (hostId: string, agentId: string) => `paseo://h/${hostId}/agent/${agentId}`;

/** Cards of one conversation: the one it works on now first, then unfinished ones. */
export function cardsOf(rows: ChatCard[] | undefined, hostId: string, agentId: string) {
  const url = chatUrl(hostId, agentId);
  return (rows ?? []).filter((row) => row.chat_url === url);
}

/** Cards of several conversations. A card that moved between them appears once. */
export function cardsOfAll(rows: ChatCard[] | undefined, hostId: string, agentIds: string[]) {
  const urls = new Set(agentIds.map((id) => chatUrl(hostId, id)));
  const cards = new Map<string, ChatCard>();
  for (const row of rows ?? []) if (urls.has(row.chat_url) && !cards.has(row.task_id)) cards.set(row.task_id, row);
  return [...cards.values()];
}

/** Questions follow the card, so an earlier session's conversation also shows what still waits. */
export function questionsOf(questions: Decision[] | undefined, taskId: string) {
  const items = (questions ?? []).filter((item) => item.context.task_id === taskId);
  return { pending: items.filter(isPendingQuestion), finished: items.filter((item) => !isPendingQuestion(item)) };
}

// Every press is a new request, so the same card or question opens again after the user moved on.
export const cardScreen = (taskId: string, archived = false) => ({
  screenId: "board", params: { card: taskId, n: newRequestId(), ...(archived ? { archived: "1" } : {}) },
});
export const questionScreen = (id: string) => ({
  screenId: "decisions", params: { question: id, n: newRequestId() },
});

export type Draft = { choice: string; input: string };
const empty: Draft = { choice: "", input: "" };

/** Answers being written. They outlive a screen and are the same in the panel and in 내 결정. */
export function createDrafts() {
  const drafts = new Map<string, Draft>();
  const listeners = new Set<() => void>();
  return {
    get: (id: string) => drafts.get(id) ?? empty,
    set(id: string, draft: Draft) {
      if (draft.choice || draft.input) drafts.set(id, draft);
      else drafts.delete(id);
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
export const drafts = createDrafts();
