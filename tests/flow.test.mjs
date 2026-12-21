import assert from "node:assert/strict";
import { test } from "node:test";
import { ago, flowAlerts, sessionState } from "../paseo/shared/flow.ts";

const now = Date.parse("2026-12-17T03:00:00.000Z");
const before = (minutes) => new Date(now - minutes * 60_000).toISOString();
const flow = (change = {}) => ({
  session: { chat_url: "paseo://h/h/agent/a", started_at: before(90) },
  report: null, hold: null, last_at: before(5), delivery_error: null, ...change,
});

test("session state separates a working, a stopped and an ended session", () => {
  assert.equal(sessionState({ status: "running" }), "working");
  assert.equal(sessionState({ status: "idle", activeTurn: {} }), "working");
  assert.equal(sessionState({ status: "idle", backgroundWork: { count: 1 } }), "working");
  assert.equal(sessionState({ status: "idle", activeTurn: null, backgroundWork: { count: 0 } }), "idle");
  assert.equal(sessionState({ status: "closed" }), "idle");
  for (const status of ["idle", "closed", "error"]) assert.equal(sessionState({ status, archivedAt: before(1) }), "ended");
  assert.equal(sessionState({ status: "error" }), "error");
  assert.equal(sessionState(null), "unknown");
});

test("a running card without a report for 30 minutes is flagged, also when the session cannot be read", () => {
  assert.deepEqual(flowAlerts(flow({ last_at: before(29) }), "running", "working", now), []);
  for (const state of ["working", "unknown", undefined])
    assert.deepEqual(flowAlerts(flow({ last_at: before(30) }), "running", state, now), ["마지막 기록이 30분 전입니다"]);
});

test("a session that stopped without asking is flagged after the grace period", () => {
  assert.deepEqual(flowAlerts(flow({ last_at: before(1) }), "running", "idle", now), []);
  assert.equal(flowAlerts(flow(), "running", "idle", now).length, 1);
  assert.deepEqual(flowAlerts(flow(), "awaiting", "idle", now), []);
});

test("ended sessions and undelivered answers are flagged while held or finished cards stay quiet", () => {
  assert.deepEqual(flowAlerts(flow({ last_at: before(1) }), "awaiting", "ended", now), ["메인 세션이 보관됐습니다"]);
  assert.deepEqual(flowAlerts(flow({ last_at: before(90) }), "running", "error", now), ["메인 세션이 오류로 멈췄습니다"]);
  assert.equal(flowAlerts(flow({ delivery_error: "닫힌 대화" }), "running", "working", now).length, 1);
  assert.deepEqual(flowAlerts(flow({ hold: { reason: "", held_at: before(1) }, last_at: before(300) }), "running", "idle", now), []);
  assert.deepEqual(flowAlerts(flow({ session: null, last_at: before(300) }), "done", undefined, now), []);
});

test("elapsed time is readable", () => {
  assert.deepEqual([0, 5, 60, 1500].map((minutes) => ago(before(minutes), now)), ["방금", "5분 전", "1시간 전", "1일 전"]);
});

test("a count in the progress view is compared before it is drawn, so 0 never reaches the screen", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../paseo/client/flow.tsx", import.meta.url), "utf8");
  const counts = [...source.matchAll(/const (\w+) = [^;\n]*\.length;/g)].map((match) => match[1]);
  assert.ok(counts.includes("waitingAnswers"));
  for (const name of counts) assert.doesNotMatch(source, new RegExp(`\\{${name} &&`), `${name}가 0이면 화면에 "0"이 그려집니다`);
});
