import assert from "node:assert/strict";
import { test } from "node:test";
import { createActiveBoards } from "../paseo/shared/active-board.ts";

const active = (boards, host, ...items) => items.map((item) => boards.isActive(host, item.id));

test("without a screen report, only the newest mounted board is active", () => {
  const boards = createActiveBoards();
  const a = boards.mount("H", { home: "1" }), b = boards.mount("H", { home: "2" }), c = boards.mount("H", { stage: "todo", n: "3" });
  assert.deepEqual(active(boards, "H", a, b, c), [false, false, true]);
  c.unmount();
  assert.deepEqual(active(boards, "H", a, b), [false, true]);
});

test("the open screen's params pick the active board; leaving the board stops all, returning resumes", () => {
  const boards = createActiveBoards();
  const a = boards.mount("H", { home: "1" }), b = boards.mount("H", { home: "2" });
  let changes = 0;
  boards.subscribe(() => changes++);
  boards.setScreen("H", { screenId: "board", params: { home: "1" } });
  assert.deepEqual(active(boards, "H", a, b), [true, false]);
  boards.setScreen("H", { screenId: "board", params: { home: "1" } });
  assert.equal(changes, 1, "an identical report is not a change");
  boards.setScreen("H", null);
  assert.deepEqual(active(boards, "H", a, b), [false, false]);
  boards.setScreen("H", { screenId: "decisions", params: {} });
  assert.deepEqual(active(boards, "H", a, b), [false, false]);
  boards.setScreen("H", { screenId: "board", params: { home: "2" } });
  assert.deepEqual(active(boards, "H", a, b), [false, true]);
  boards.setScreen("H", { screenId: "board", params: {} });
  assert.deepEqual(active(boards, "H", a, b), [false, true], "unmatched params fall back to the newest");
  boards.setScreen("H", undefined);
  assert.deepEqual(active(boards, "H", a, b), [false, true]);
});

test("hosts are independent and an unmounted board is never active", () => {
  const boards = createActiveBoards();
  const a = boards.mount("A", {}), b = boards.mount("B", {});
  assert.deepEqual([boards.isActive("A", a.id), boards.isActive("B", b.id)], [true, true]);
  boards.setScreen("A", null);
  assert.deepEqual([boards.isActive("A", a.id), boards.isActive("B", b.id)], [false, true]);
  b.unmount();
  assert.equal(boards.isActive("B", b.id), false);
});
