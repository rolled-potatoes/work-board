// Run only against a separately started local Paseo daemon and a temporary Workboard DB.
import assert from "node:assert/strict";
import { spawnSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { homedir } from "node:os";
import { connect } from "../runner/connection.mjs";

const [home, sentinel] = process.argv.slice(2);
assert(
  home && sentinel && process.env.WORKBOARD_DB,
  "Supply isolated daemon home, sentinel project ID and WORKBOARD_DB",
);
const bin = process.env.WORKBOARD_TEST_CLI || join(homedir(), ".local/bin/workboard");
function cli(...args) {
  const p = spawnSync(bin, args, { encoding: "utf8" });
  assert.equal(p.status, 0, p.stderr + p.stdout);
  return JSON.parse(p.stdout);
}
function mcp(name, args) {
  const packets = [
    {
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "acceptance", version: "1" },
      },
    },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/call", params: { name, arguments: args } },
  ];
  const p = spawnSync(bin, ["mcp"], {
    encoding: "utf8",
    input:
      packets.map((q) => JSON.stringify({ jsonrpc: "2.0", ...q })).join("\n") +
      "\n",
  });
  assert.equal(p.status, 0, p.stderr);
  const result = JSON.parse(p.stdout.trim().split("\n").at(-1)).result;
  assert(!result.isError, result.content[0].text);
  return JSON.parse(result.content[0].text);
}
const daemon = await connect(home);
const rpc = (op, args = {}) =>
  daemon.invokePluginRpc("workboard", "board.call", { op, args });
let server;
try {
  // Positive isolation check before the first mutation through the registered plugin.
  assert(
    (await rpc("project.list")).some((p) => p.id === sentinel),
    "The plugin is not reading the test database",
  );
  server = spawn(bin, ["serve", "--port", "0"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const [url] = await once(createInterface({ input: server.stdout }), "line");
  async function web(op, args) {
    const res = await fetch(url + "/api", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ op, args }),
    });
    const v = await res.json();
    assert(res.ok, JSON.stringify(v));
    return v;
  }
  const project = await rpc("project.create", { title: "네 진입점 인수" });
  assert.equal(project.cwd, null);
  const task = cli("task", "create", project.id, "메모");
  assert.equal((await rpc("task.show", { id: task.id })).title, "메모");
  const updated = mcp("task_edit", {
    id: task.id,
    expected_revision: 1,
    instruction: "한 줄로 작성",
    acceptance: "목적을 설명한다",
  });
  assert.equal(
    (await web("task.show", { id: task.id })).revision,
    updated.revision,
  );
  await rpc("task.edit", {
    id: task.id,
    why: "같은 카드를 확인",
    expected_revision: updated.revision,
  });
  const run = await web("run.start", { task_id: task.id, mode: "manual" });
  mcp("run_submit", {
    id: run.id,
    result: "목적을 설명했다",
    evidence: "본문과 대조했다",
  });
  await rpc("run.review", {
    id: run.id,
    decision: "accept",
    note: "검증 완료",
  });
  const pending = cli("task", "show", task.id);
  assert.equal(pending.status, "awaiting");
  assert.equal(pending.can_start_manual, false);
  assert.equal(pending.can_cleanup, false);
  const get = { id: task.id };
  assert.deepEqual(await rpc("task.show", get), pending);
  assert.deepEqual(await web("task.show", get), pending);
  assert.deepEqual(mcp("task_show", get), pending);
  await assert.rejects(rpc("task.cleanupPreview", get));
  await assert.rejects(rpc("run.start", { task_id: task.id, mode: "manual" }));
  const decision = await rpc("run.requestCompletion", { id: run.id, kind: "result" });
  await rpc("decision.answer", { id: decision.id, choice: "결과 확인·완료" });
  const result = cli("task", "show", task.id);
  assert.equal(result.status, "done");
  assert.equal(result.runs[0].id, run.id);
  const grouping = mcp("task_create", {
    project_id: project.id,
    title: "정리할 묶음",
  });
  cli("task", "create", project.id, "하위 카드", "--parent-id", grouping.id);
  const deleted = await rpc("task.delete", {
    id: grouping.id,
    expected_revision: grouping.revision,
  });
  assert.deepEqual(deleted, { id: grouping.id, deleted_cards: 2 });
  assert.deepEqual(
    (await web("task.list", { project_id: project.id })).map((t) => t.id),
    [task.id],
  );
  const removedProject = await rpc("project.delete", { id: project.id });
  assert.deepEqual(removedProject, { id: project.id, deleted_cards: 1 });
  const remaining = mcp("project_list", {}).map((p) => p.id);
  assert(!remaining.includes(project.id) && remaining.includes(sentinel));
  console.log(
    JSON.stringify({
      project: project.id,
      task: task.id,
      run: run.id,
      status: result.status,
      revision: result.revision,
      deleted_cards: deleted.deleted_cards + removedProject.deleted_cards,
    }),
  );
} finally {
  server?.kill();
  await daemon.close();
}
