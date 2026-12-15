import { test } from "node:test";
import assert from "node:assert/strict";
import { inspectResult, readResult } from "../runner/result.mjs";

const result = {
  run_id: "fixture-c",
  result: "C 문구",
  evidence: "파일을 다시 읽었습니다.",
  links: ["proof-c.txt"],
};
const json = JSON.stringify(result);
test("Paseo idle lastMessage with separator, JSON fence, or plain structured final", () => {
  for (const value of [
    json,
    "\n\n---\n\n" + json,
    "담당자 설명\n\n---\n\n```json\n" + json + "\n```",
  ])
    assert.deepEqual(readResult(value, "delegate", "fixture-c"), result);
});
test("reject ambiguous text, stale run IDs, invalid worker or reviewer output", () => {
  for (const value of [
    "example: " + json,
    json + "\nextra",
    JSON.stringify({ ...result, links: 4 }),
  ])
    assert.equal(readResult(value, "delegate", "fixture-c"), null);
  assert.equal(readResult(json, "delegate", "other"), null);
  assert.equal(readResult(json, "batch", "fixture-c"), null);
  const verdict = {
    run_id: "fixture-c",
    decision: "accept",
    note: "검증했습니다.",
  };
  assert.deepEqual(
    readResult(JSON.stringify(verdict), "batch", "fixture-c"),
    verdict,
  );
});
test("join evidence listed per acceptance condition", () => {
  const listed = { ...result, evidence: ["AC-1 통과", "AC-2 통과"] };
  assert.deepEqual(readResult(JSON.stringify(listed), "delegate", "fixture-c"), {
    ...result,
    evidence: "AC-1 통과\nAC-2 통과",
  });
  for (const evidence of [[], ["AC-1", ""], [1]])
    assert.equal(readResult(JSON.stringify({ ...result, evidence }), "delegate", "fixture-c"), null);
});
test("report why a final for this run cannot be collected", () => {
  const found = inspectResult(JSON.stringify({ ...result, evidence: {}, links: 4 }), "delegate", "fixture-c");
  assert.match(found.problem, /evidence/);
  assert.match(found.problem, /links/);
  assert.equal(inspectResult("작업 중입니다.", "delegate", "fixture-c"), null);
  assert.equal(inspectResult(JSON.stringify({ ...result, links: 4 }), "delegate", "other"), null);
  assert.match(inspectResult(JSON.stringify({ run_id: "fixture-c", decision: "ok", note: "" }), "batch", "fixture-c").problem, /decision.*note/);
});
