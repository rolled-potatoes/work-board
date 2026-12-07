import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPermission, describe, listPending } from "../paseo/shared/permissions.ts";

const request = {
  id: "read-1", name: "Read", provider: "fixture", kind: "tool",
  detail: { type: "read", filePath: "/fixture/a" },
};
const shown = { agentId: "agent-a", title: "A", request };
const snapshot = (...pendingPermissions) => ({ agent: { id: "agent-a", title: "A", pendingPermissions } });

function fixture(reads, onSend = () => {}) {
  const sends = [];
  const handle = {
    async refresh() {
      assert.ok(reads.length, "unexpected refresh");
      const item = reads.shift();
      if (item instanceof Error) throw item;
      return item;
    },
    async respondToPermission(payload) { sends.push(payload); await onSend(); },
  };
  return { sends, agents: { ref(id) { assert.equal(id, shown.agentId); return handle; } } };
}

test("provider actions preserve order, scope, labels and the selected action id", async () => {
  const actions = [
    { id: "once", label: "Allow once", behavior: "allow" },
    { id: "session", label: "Allow for session", behavior: "allow" },
    { id: "never", label: "Reject", behavior: "deny" },
  ];
  const item = { ...shown, request: { ...request, actions } };
  assert.deepEqual(describe(item.request).actions, actions);
  for (const action of actions) {
    const { agents, sends } = fixture([snapshot(item.request), snapshot()]);
    const result = await checkPermission(agents, item, action.id);
    assert.equal(result.item, undefined);
    assert.deepEqual(sends, [{ requestId: request.id, response: { behavior: action.behavior,
      selectedActionId: action.id, ...(action.behavior === "deny" && { message: "Denied by user" }) } }]);
  }
});

test("ordinary defaults and implementation effect match the native choices", () => {
  const choices = r => describe(r).actions.map(a => [a.id, a.label]);
  assert.deepEqual(choices(request), [["reject", "거부"], ["accept", "수락"]]);
  const plan = { ...request, kind: "plan", metadata: { planText: "Build report" } };
  assert.deepEqual(choices(plan), [["reject", "거부"], ["accept", "구현"]]);
  assert.equal(describe(plan).plan, "Build report");
  for (const unsupported of [{ ...request, kind: "question" }, { ...request, kind: "plan" },
    { ...request, detail: undefined }, { ...request, actions: [{ label: "?", id: "", behavior: "allow" }] }]) {
    assert.deepEqual(choices(unsupported), []);
  }
});

test("withdrawal, prior response, changed scope, and leaving host never send", async () => {
  for (const next of [null, snapshot(), snapshot({ ...request, input: { recursive: true } })]) {
    const { agents, sends } = fixture([next]);
    const result = await checkPermission(agents, shown, "accept");
    assert.equal(sends.length, 0);
    if (next?.agent.pendingPermissions.length) assert.match(result.message, /변경/);
    else assert.match(result.message, /더 이상 대기/);
  }
  const { agents, sends } = fixture([snapshot(request)]);
  await checkPermission(agents, shown, "accept", () => false);
  assert.equal(sends.length, 0);
});

test("transport failure and ambiguous results require a fresh read and never resend", async () => {
  for (const next of [snapshot(request), new Error("offline"), snapshot()]) {
    const { agents, sends } = fixture([snapshot(request), next, snapshot(request)], () => { throw new Error("lost response"); });
    const result = await checkPermission(agents, shown, "reject");
    assert.match(result.message, /전송 오류/);
    assert.equal(!!result.blocked, !!result.item);
    await checkPermission(agents, shown);
    assert.equal(sends.length, 1);
  }
  const { agents, sends } = fixture([new Error("disconnected")]);
  await assert.rejects(checkPermission(agents, shown, "accept"), /disconnected/);
  assert.equal(sends.length, 0);
});

test("every page is read and equal request ids in distinct conversations stay separate", async () => {
  const agent = snapshot(request).agent;
  const cursors = [];
  const rows = await listPending({ list: async ({ page }) => {
    cursors.push(page.cursor);
    return { entries: [{ agent: { ...agent, id: page.cursor || "first" } }],
      pageInfo: { hasMore: !page.cursor, nextCursor: page.cursor ? null : "second" } };
  } });
  assert.deepEqual(cursors, [undefined, "second"]);
  assert.deepEqual(rows.map(r => r.agentId), ["first", "second"]);
});

test("deduplication retains edit contents even when they equal the displayed path", () => {
  const item = describe({ ...request, detail: { type: "edit", filePath: "/fixture/a", newString: "/fixture/a" } });
  assert.equal(item.target, "/fixture/a");
  assert.deepEqual(JSON.parse(item.details), { newString: "/fixture/a" });
});
