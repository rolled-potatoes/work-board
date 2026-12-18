import assert from "node:assert/strict";
import { setImmediate as settle } from "node:timers/promises";
import { test } from "node:test";
import { createInbox, decisionDestination, inboxIndicator, isPendingQuestion } from "../paseo/shared/decision-inbox.ts";
import { listPending } from "../paseo/shared/permissions.ts";
import { watchQuestions } from "../paseo/server/question-watcher.ts";

test("decision address specifies the only destination and must match in full", () => {
  assert.deepEqual(decisionDestination("paseo://h/other-host/agent/registered-po"),
    { serverId: "other-host", agentId: "registered-po", focusHost: true });
  for (const bad of [undefined, null, "", "wrong", "paseo://h/host/agent/",
    "paseo://h/host/agent/po?active", "paseo://h/host/agent/po/extra", "paseo://h/host/agent/po\n"]) {
    assert.equal(decisionDestination(bad), undefined);
  }
});

test("a closed question no longer waits, with or without a recorded answer", () => {
  const closed = { reason: "채팅에서 답함", at: "2026-12-18T00:00:00.000+00:00" };
  assert.equal(isPendingQuestion({ answer: null, context: {} }), true);
  assert.equal(isPendingQuestion({ answer: null, context: { closed } }), false);
  assert.equal(isPendingQuestion({ answer: "가", context: { closed } }), false);
});

test("one host snapshot for menu and panel, including partial errors and saved answers", async () => {
  let questions = [
    { id: "review", answer: null, context: {} },
    { id: "review", answer: null, context: {} },
    { id: "previous", answer: null, context: { superseded_by: "review" } },
  ];
  let permissions = [{ agentId: "A", request: { id: "1" } }];
  let reads = 0;
  let offline = false;
  const inbox = createInbox({
    questions: async () => { reads++; return questions; },
    permissions: async () => { if (offline) throw Error("offline"); return permissions; },
  });
  const indicator = () => inboxIndicator(inbox.snapshot());
  assert.equal(indicator(), "확인 중");
  const menu = inbox.subscribe(() => {});
  try {
    await settle();
    assert.equal(indicator(), 2);
    const panel = inbox.subscribe(() => {});
    panel();
    assert.equal(reads, 1);
    questions = [{ id: "review", answer: "A", delivery: "failed" }];
    permissions = [];
    offline = true;
    await inbox.refresh();
    assert.equal(indicator(), "갱신 지연 · 마지막 2건");
    assert.equal(inbox.snapshot().questions[0].delivery, "failed");
    offline = false;
    await inbox.refresh();
    assert.equal(indicator(), null);
    offline = true;
    await inbox.refresh();
    assert.equal(indicator(), "갱신 지연 · 마지막 0건");
    offline = false;
    questions[0].delivery = "queued";
    await inbox.refresh();
    assert.equal(indicator(), null);
  } finally { menu(); }
});

test("first failure, independent host and late response after changing host", async () => {
  let finish;
  const a = createInbox({ questions: () => new Promise(r => { finish = r; }), permissions: async () => [] });
  const b = createInbox({ questions: async () => { throw Error("offline"); }, permissions: async () => [] });
  const hide = a.subscribe(() => {});
  hide();
  const close = b.subscribe(() => {});
  try {
    finish([{ id: "late", answer: null, context: {} }]);
    await settle();
    assert.equal(inboxIndicator(b.snapshot()), "갱신 지연");
    assert.equal(a.snapshot().questions, undefined);
  } finally { close(); }
});

test("one attempt per new ID, including equal totals, batched questions, failure, restart and recovery", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  let ids = ["review", "review"];
  let superseded = [];
  let failed = false;
  let sendStatus = "sent";
  const calls = [];
  const read = async () => {
    if (failed) throw Error("offline");
    return [
      ...ids.map(id => ({ id, answer: null, context: {} })),
      ...superseded.map(id => ({ id, answer: null, context: { superseded_by: "new" } })),
    ];
  };
  const notifications = { async send(input) {
    calls.push(input);
    if (sendStatus === "unknown") throw Error();
    return sendStatus === "sent" ? { status: "sent", notificationId: "fixture" } : { status: sendStatus };
  } };
  let stop = watchQuestions(read, notifications);
  const tick = async () => { t.mock.timers.tick(10_000); await settle(); };
  try {
    await settle();
    assert.equal(calls.length, 0);
    superseded = ["obsolete"];
    await tick();
    assert.equal(calls.length, 0);
    ids = ["new", "new"];
    await tick();
    assert.deepEqual(calls[0], { title: "내 결정에 새 질문이 있습니다", body: "새 질문 1건",
      open: { type: "screen", screenId: "decisions" } });
    ids = ["a", "b"];
    sendStatus = "rate_limited";
    await tick();
    assert.equal(calls[1].body, "새 질문 2건");
    sendStatus = "unknown";
    ids.push("c");
    await tick();
    for (let i = 0; i < 8; i++) await tick();
    ids = ["review", "a"];
    await tick();
    assert.equal(calls.length, 3);
    failed = true;
    await tick();
    failed = false;
    ids.push("during-outage");
    await tick();
    assert.equal(calls.length, 3);
    stop();
    ids.push("during-restart");
    stop = watchQuestions(read, notifications);
    await settle();
    await tick();
    assert.equal(calls.length, 3);
  } finally { stop(); }
});

test("reopening a hidden menu refreshes input permissions from every page, including background agents", async () => {
  const request = { id: "question", kind: "question" };
  const entry = id => ({ agent: { id, pendingPermissions: [request, request] } });
  let background = true;
  const cursors = [];
  const agents = { list: async ({ filter, page }) => {
    assert.equal(filter.includeBackground, true);
    cursors.push(page.cursor);
    if (page.cursor === undefined)
      return { entries: [entry("visible")], pageInfo: { hasMore: true, nextCursor: "page2" } };
    return { entries: [entry("visible"), ...(background ? [entry("background")] : [])], pageInfo: { hasMore: false } };
  } };
  const inbox = createInbox({
    questions: async () => [{ id: "question", answer: null, context: {} }], permissions: () => listPending(agents),
  });
  const remove = inbox.subscribe(() => {});
  await settle();
  remove();
  assert.equal(inboxIndicator(inbox.snapshot()), 3);
  background = false;
  const hide = inbox.subscribe(() => {});
  try {
    await settle();
    assert.equal(inboxIndicator(inbox.snapshot()), 2);
    assert.deepEqual(cursors, [undefined, "page2", undefined, "page2"]);
  } finally { hide(); }
});
