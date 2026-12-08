import assert from "node:assert/strict";
import test from "node:test";
import { recoveredCreation } from "../runner/creation.mjs";
import { PreSendRefusal } from "../runner/catalog.mjs";

test("receipt reconciliation distinguishes absent, confirmed and indeterminate deliveries", async () => {
  const q = {run_id:"run",message_id:"msg",prompt:"[Workboard msg]\n작업"};
  let receipt = null, present = false, prompts = [], received = false, releases = 0;
  const daemon = {
    observe(type, query) {
      assert.equal(type, "creation.subscribe.response");
      assert.equal(query.idempotencyKey, q.run_id);
      return {ready:Promise.resolve({snapshot:receipt}), release:async()=>{releases++;}};
    },
    listAgentTimelinePrompts:async()=>({prompts})
  };
  const agent = {id:"run", metadata:{"workboard.run":"run"}, refresh:async()=>present};
  const check = () => recoveredCreation(daemon, agent, q, async()=>({received}));
  assert.equal(await check(), false);
  receipt = {kind:"agent", idempotencyKey:"run", phase:"agent_ready", agentId:"run"};
  const unknown = e => !(e instanceof PreSendRefusal) && /확인 대기/.test(e.message);
  await assert.rejects(check(), unknown);
  present = true;
  await assert.rejects(check(), unknown);
  prompts = [{preview:"[Workboard other]"}];
  await assert.rejects(check(), unknown);
  received = true;
  assert.equal(await check(),true);
  received = false;
  prompts = [{preview:"[Workboard msg]\n작업"}];
  assert.equal(await check(),true);
  receipt.agentId = "other";
  await assert.rejects(check(),unknown);
  assert.equal(releases,7);
  daemon.observe = () => ({ready:Promise.reject(new Error("offline")),release:async()=>{}});
  await assert.rejects(check(), /offline/);
});
