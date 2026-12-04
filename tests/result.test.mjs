import { test } from "node:test";
import assert from "node:assert/strict";
import { readResult } from "../runner/result.mjs";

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
