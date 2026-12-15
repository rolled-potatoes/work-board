import assert from "node:assert/strict";
import { setImmediate as settle } from "node:timers/promises";
import { test } from "node:test";
import { countsStatus, createCounts } from "../paseo/shared/board-counts.ts";
import { boardCounts, stages, waitingStages, workingStages } from "../paseo/shared/board.ts";

const counts = (n) => ({ stages: { todo: n, planning: n, ready: n, running: n, review: n, awaiting: n }, total: 6 * n });

test("the sidebar uses the board's own stage names, waiting stages first", () => {
  assert.deepEqual(waitingStages.map((key) => stages[key]), ["검토", "사용자 판단 대기", "실행 대기", "할 일"]);
  assert.deepEqual(workingStages.map((key) => stages[key]), ["기획 중", "진행 중"]);
  assert.equal(boardCounts.parse(counts(1)).total, 6);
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
