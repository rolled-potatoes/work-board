import assert from "node:assert/strict";
import { setImmediate as settle } from "node:timers/promises";
import { test } from "node:test";
import { countsStatus, createCounts } from "../paseo/shared/board-counts.ts";
import { boardCounts, kanban, openStages, stages } from "../paseo/shared/board.ts";

const counts = (n) => ({ stages: { todo: n, running: n, awaiting: n }, total: 3 * n });

test("the sidebar uses the board's own stage names, what waits for the user first", () => {
  assert.deepEqual(openStages.map((key) => stages[key]), ["내 확인 필요", "진행 중", "할 일"]);
  assert.deepEqual(Object.values(stages), ["할 일", "진행 중", "내 확인 필요", "완료"]);
  assert.equal(boardCounts.parse(counts(1)).total, 3);
  assert.throws(() => boardCounts.parse({ stages: {}, total: 0 }));
});

test("first read or first failure never shows zero; later failure keeps the last counts and recovers", async () => {
  let answer = counts(3);
  let offline = false;
  let reads = 0;
  const store = createCounts(async () => { reads++; if (offline) throw Error("offline"); return answer; });
  assert.deepEqual(countsStatus(store.snapshot()), { counts: undefined, stale: false, loading: true });
  const stop = store.subscribe(() => {});
  try {
    await settle();
    assert.deepEqual(countsStatus(store.snapshot()), { counts: counts(3), stale: false, loading: false });
    offline = true;
    answer = counts(5);
    await store.refresh();
    assert.deepEqual(countsStatus(store.snapshot()), { counts: counts(3), stale: true, loading: false });
    offline = false;
    await store.refresh();
    assert.deepEqual(countsStatus(store.snapshot()), { counts: counts(5), stale: false, loading: false });
  } finally { stop(); }

  offline = true;
  const first = createCounts(async () => { throw Error("offline"); });
  const stopFirst = first.subscribe(() => {});
  try {
    await settle();
    assert.deepEqual(countsStatus(first.snapshot()), { counts: undefined, stale: true, loading: false });
  } finally { stopFirst(); }
});

test("polling is shared, repeats while subscribed, and stops after the last unsubscribe", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0;
  const store = createCounts(async () => { reads++; return counts(1); });
  const one = store.subscribe(() => {});
  const two = store.subscribe(() => {});
  await settle();
  assert.equal(reads, 1);
  t.mock.timers.tick(4000);
  await settle();
  assert.equal(reads, 2, "next read within the 10 second requirement");
  one();
  t.mock.timers.tick(4000);
  await settle();
  assert.equal(reads, 3);
  two();
  t.mock.timers.tick(60000);
  await settle();
  assert.equal(reads, 3);
});

import { newRequestId, pressFold, takeRequest } from "../paseo/shared/stage-focus.ts";

const isStage = (v) => ["todo", "review", "awaiting", "ready", "planning", "running"].includes(v);

test("R-1: request ids do not repeat, including after the page is read again", () => {
  const ids = new Set(Array.from({ length: 1000 }, newRequestId));
  assert.equal(ids.size, 1000);
  // A reload restarts the counter at 1, but the time part still differs.
  const before = newRequestId();
  const consumed = new Map();
  assert.deepEqual(takeRequest(consumed, "h", { stage: "review", n: before }, isStage), { kind: "stage", stage: "review" });
  const later = `${(Date.now() + 5).toString(36)}-1`;
  assert.deepEqual(takeRequest(consumed, "h", { stage: "todo", n: later }, isStage), { kind: "stage", stage: "todo" });
});

test("a request is applied once per host; reopening with the same params is not a new request", () => {
  const consumed = new Map();
  assert.equal(takeRequest(consumed, "h", { stage: "review", n: "a" }, isStage)?.kind, "stage");
  assert.equal(takeRequest(consumed, "h", { stage: "review", n: "a" }, isStage), null);
  assert.equal(takeRequest(consumed, "other", { stage: "review", n: "a" }, isStage)?.kind, "stage");
  assert.equal(takeRequest(consumed, "h", { stage: "done", n: "b" }, isStage), null);
  assert.equal(takeRequest(consumed, "h", {}, isStage), null);
});

test("R-4: a title press is a home request, applied once, distinct from a stage request", () => {
  const consumed = new Map();
  assert.deepEqual(takeRequest(consumed, "h", { home: "x" }, isStage), { kind: "home" });
  assert.equal(takeRequest(consumed, "h", { home: "x" }, isStage), null);
});

test("R-3: folding another stage keeps the opened stage's saved fold", () => {
  assert.deepEqual(pressFold(["review", "todo"], "todo", "review"), { saved: ["review"], focus: "review" });
  assert.deepEqual(pressFold(["review"], "todo", "review"), { saved: ["review", "todo"], focus: "review" });
});

test("pressing the opened stage returns to its saved fold, or folds it if it was saved open", () => {
  assert.deepEqual(pressFold(["review"], "review", "review"), { saved: null, focus: null });
  assert.deepEqual(pressFold([], "review", "review"), { saved: ["review"], focus: null });
  assert.deepEqual(pressFold(["review"], "review", null), { saved: [], focus: null });
});

test("R-2: an older history entry reopened after a newer request is not applied again", () => {
  const consumed = new Map();
  assert.deepEqual(takeRequest(consumed, "h", { home: "a" }, isStage), { kind: "home" });
  assert.equal(takeRequest(consumed, "h", { stage: "awaiting", n: "b" }, isStage)?.kind, "stage");
  assert.equal(takeRequest(consumed, "h", { home: "a" }, isStage), null, "returning to the older title-press entry");
  assert.equal(takeRequest(consumed, "h", { stage: "awaiting", n: "b" }, isStage), null);
});

test("kanban schema accepts summary cards without heavy body fields", () => {
  const parsed = kanban.parse({
    projects: [{ id: "p1", title: "P", cwd: null, work_paths: [] }],
    cards: [{ id: "t1", project_id: "p1", parent_id: null, title: "Card", status: "todo", revision: 1, grade: "B", after: [] }],
    visible_roots: ["t1"],
  });
  assert.equal(parsed.cards[0].title, "Card");
});
