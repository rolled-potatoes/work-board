import assert from "node:assert/strict";
import { test } from "node:test";
import { cardScreen, cardsOf, createDrafts, questionScreen, questionsOf } from "../paseo/shared/chat-cards.ts";
import { chatCard } from "../paseo/shared/board.ts";
import { cardRequest, takeRequest } from "../paseo/shared/stage-focus.ts";

const row = (task_id, chat_url) => chatCard.parse({ chat_url, task_id, title: task_id, status: "running",
  project_title: "P", archived: false, current: true, step: null, next: null });

test("a conversation shows only its own cards, on its own host", () => {
  const rows = [row("a", "paseo://h/one/agent/x"), row("b", "paseo://h/two/agent/x"), row("c", "paseo://h/one/agent/xy")];
  assert.deepEqual(cardsOf(rows, "one", "x").map((item) => item.task_id), ["a"]);
  assert.deepEqual(cardsOf(rows, "one", "unrelated"), []);
  assert.deepEqual(cardsOf(undefined, "one", "x"), []);
});

test("questions of a card split into waiting and finished, including replaced and closed ones", () => {
  const ask = (id, task_id, answer = null, context = {}) => ({ id, answer, context: { task_id, ...context } });
  const { pending, finished } = questionsOf([ask("1", "a"), ask("2", "a", "예"), ask("3", "b"),
    ask("4", "a", null, { superseded_by: "1" }), ask("5", "a", null, { closed: { reason: "r", at: "t" } })], "a");
  assert.deepEqual(pending.map((item) => item.id), ["1"]);
  assert.deepEqual(finished.map((item) => item.id), ["2", "4", "5"]);
});

test("opening a card is applied once per press, and its address still names the card after a reload", () => {
  const consumed = new Map();
  const never = () => false;
  const first = cardScreen("a"), again = cardScreen("a", true);
  assert.deepEqual(takeRequest(consumed, "h", first.params, never), { kind: "card", card: "a", archived: false });
  assert.equal(takeRequest(consumed, "h", first.params, never), null);
  assert.deepEqual(takeRequest(consumed, "h", again.params, never), { kind: "card", card: "a", archived: true });
  assert.deepEqual(cardRequest(first.params), { kind: "card", card: "a", archived: false });
  assert.equal(cardRequest({ home: "x" }), null);
  assert.notEqual(questionScreen("q").params.n, questionScreen("q").params.n);
});

test("an answer being written is shared between views and cleared once saved", () => {
  const drafts = createDrafts();
  let seen = 0;
  const stop = drafts.subscribe(() => { seen++; });
  assert.equal(drafts.get("q"), drafts.get("other"));
  drafts.set("q", { choice: "", input: "작성 중" });
  assert.equal(drafts.get("q").input, "작성 중");
  assert.equal(drafts.get("q"), drafts.get("q"));
  drafts.set("q", { choice: "", input: "" });
  assert.deepEqual(drafts.get("q"), { choice: "", input: "" });
  stop();
  assert.equal(seen, 2);
});
