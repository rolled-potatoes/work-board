import assert from "node:assert/strict";
import test from "node:test";
import { sendSelected } from "../runner/model.mjs";

import { modelCatalog, PreSendRefusal, supported } from "../runner/catalog.mjs";

function fixture() {
  const calls=[];
  const agent={ id:"po",cwd:"/project",status:"idle",runtimeInfo:{provider:"codex",model:"sol",thinkingOptionId:"medium"},
    current:()=>({provider:"codex"}),refresh:async()=>{},send:async()=>calls.push("send") };
  const catalog={providers:{waitForReady:async()=>({entries:[{provider:"codex",status:"ready"}]}),listModels:async()=>({models:[{id:"astra",thinkingOptions:[{id:"high"}]}]})}};
  const daemon={listAgentTimelinePrompts:async()=>({prompts:[]}),
    setAgentModel:async(_id,model)=>{calls.push("model");agent.runtimeInfo.model=model;},
    setAgentThinkingOption:async(_id,effort)=>{calls.push("effort");agent.runtimeInfo.thinkingOptionId=effort;}};
  const q={cwd:"/project",message_id:"one",prompt:"[Workboard one]\n검수",selection:{selected:"codex/astra@high"}};
  const send=(queue=async()=>({pending:false}))=>sendSelected(catalog,daemon,agent,q,queue);
  return {agent,daemon,q,calls,send,catalog};
}
test("reused PO changes and verifies both settings before one send",async()=>{
  const f=fixture();await f.send();assert.deepEqual(f.calls,["model","effort","send"]);
  f.daemon.listAgentTimelinePrompts=async()=>({prompts:[{preview:"[Workboard one]\n검수"}]});
  await f.send();assert.deepEqual(f.calls,["model","effort","send"]);
});
test("busy, pending, unsupported or partial updates never send a fallback",async()=>{
  const f=fixture();f.agent.status="running";await assert.rejects(f.send());assert.deepEqual(f.calls,[]);
  f.agent.status="idle";await assert.rejects(f.send(async()=>({pending:true})));assert.deepEqual(f.calls,[]);
  await assert.rejects(supported(f.catalog,"codex/astra@max","/tmp"));assert.deepEqual(f.calls,[]);
  f.daemon.setAgentThinkingOption=async()=>{};await assert.rejects(f.send());assert.deepEqual(f.calls,["model"]);
  f.q.selection.selected="codex/removed@medium";await assert.rejects(f.send());assert.deepEqual(f.calls,["model"]);
});

test("provider mismatch is final only before sending; catalog and status errors are retryable", async () => {
  const f = fixture();
  f.q.selection.selected = "different/astra@high";
  await assert.rejects(f.send(), PreSendRefusal);
  assert.deepEqual(f.calls, []);
  f.q.selection.selected = "codex/astra@high";
  f.catalog.providers.listModels = async () => ({ error: "connection lost" });
  await assert.rejects(f.send(), e => !(e instanceof PreSendRefusal) && /목록 조회 실패/.test(e.message));
  assert.deepEqual(f.calls, []);
  f.daemon.listAgentTimelinePrompts = async () => ({ prompts: [{preview: "[Workboard one]"}] });
  await f.send(); // Even a withdrawn candidate cannot invalidate a received message.
  assert.deepEqual(f.calls, []);
});

test("catalog distinguishes an explicit effort from an unconfirmed default or discovery failure", async () => {
  const {catalog} = fixture();
  catalog.providers.waitForReady = async ({cwd}) => {
    assert.equal(cwd, "/project");
    return {entries: [{provider:"codex", status:"ready"}, {provider:"other", status:"error", error:"timeout"},
                      {provider:"withdrawn", enabled:false, status:"ready"}]};
  };
  catalog.providers.listModels = async (provider, {cwd}) => {
    assert.equal(provider, "codex");
    assert.equal(cwd, "/project");
    return {models:[{id:"only", thinkingOptions:[{id:"high"}]}, {id:"unknown", defaultThinkingOptionId:"high"},
                    {id:"hidden", isSelectable:false, thinkingOptions:[{id:"high"}]}]};
  };
  const listing = await modelCatalog(catalog, "/project");
  assert.deepEqual(listing.models.map(m => [m.model, m.efforts]), [["only",["high"]],["unknown",[]]]);
  assert.deepEqual(listing.errors, [{provider:"other",message:"timeout"}]);
  await supported(catalog, "codex/only@high", "/project");
  for (const selection of ["codex/only@ultra","codex/unknown@high","withdrawn/only@high"])
    await assert.rejects(supported(catalog, selection, "/project"), PreSendRefusal);
});

test("a reused PO checks support in both the card directory and its actual conversation directory", async () => {
  const f = fixture();
  f.agent.cwd = "/existing-po";
  const checked = [];
  f.catalog.providers.listModels = async (_provider, {cwd}) => {
    checked.push(cwd);
    return {models: [{id:"astra", thinkingOptions: cwd === "/project" ? [{id:"high"}] : []}]};
  };
  await assert.rejects(f.send(), PreSendRefusal);
  assert.deepEqual(checked, ["/project", "/existing-po"]);
  assert.deepEqual(f.calls, []);
});
