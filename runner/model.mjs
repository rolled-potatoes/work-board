import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { parts, PreSendRefusal, supported } from "./catalog.mjs";

function actual(agent) {
  const runtime = agent.runtimeInfo;
  return runtime?.model && runtime.thinkingOptionId
    ? runtime.provider + "/" + runtime.model + "@" + runtime.thinkingOptionId
    : null;
}

// The 0.18 client has no queue inspection method. On local 0.19 daemons the
// durable recipient queue is readable. An unavailable schema fails closed.
export async function queueState(agentId, messageId, home) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(home, "paseo.db"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT id_json FROM agent_message_queue_items WHERE recipient_id=?").all(agentId);
    return { pending: rows.length > 0, received: rows.some(r => JSON.parse(r.id_json) === messageId) };
  } finally {
    db.close();
  }
}

export async function messageReceived(daemon, agentId, messageId, queue) {
  const marker = "[Workboard " + messageId + "]";
  const seen = await daemon.listAgentTimelinePrompts(agentId);
  if (seen.error) throw new Error(seen.error);
  return seen.prompts.some(p => p.preview.startsWith(marker)) || (await queue(agentId, messageId)).received;
}

export async function sendSelected(paseo, daemon, agent, q, queue) {
  if (await messageReceived(daemon, agent.id, q.message_id, queue)) return;
  const selected = q.selection.selected;
  await agent.refresh();
  const provider = agent.current()?.provider;
  if (!provider) throw new Error("기존 PO 대화의 공급자를 조회할 수 없습니다.");
  if (provider !== parts(selected).provider)
    throw new PreSendRefusal("기존 PO 대화는 " + provider + " 공급자입니다. 같은 공급자의 허용 조합으로 재선택하세요.");
  if (!agent.cwd) throw new Error("기존 PO 대화의 실행 경로를 확인할 수 없습니다.");
  if (q.cwd !== agent.cwd) await supported(paseo, selected, q.cwd);
  const value = await supported(paseo, selected, agent.cwd);
  async function idle() {
    await agent.refresh();
    if (agent.status !== "idle" || agent.activeTurn || agent.pendingPermissions?.length || (await queue(agent.id, q.message_id)).pending)
      throw new Error("담당 PO 대화의 진행 중인 턴과 대기 메시지가 끝나야 합니다.");
  }
  await idle();
  if (agent.runtimeInfo?.model !== value.model) {
    await daemon.setAgentModel(agent.id, value.model);
    await idle();
  }
  if (agent.runtimeInfo?.thinkingOptionId !== value.effort) {
    await daemon.setAgentThinkingOption(agent.id, value.effort);
    await idle();
  }
  if (actual(agent) !== selected) throw new Error("호스트에서 요청한 모델과 effort를 확인할 수 없습니다.");
  await agent.send(q.prompt, { messageId: q.message_id, activeTurnBehavior: "queue" });
}

// A session setting alone cannot establish the model used for a specific turn.
// Read only the local Codex provider session named by this agent. Match our
// delivery marker to the provider's actual user event and its turn context.
async function codexTurn(agent, marker) {
  const session = agent.current()?.persistence?.sessionId || agent.runtimeInfo?.sessionId;
  if (!session || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(session)) return null;
  const created = new Date(parseInt(session.replaceAll("-", "").slice(0, 12), 16));
  const base = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions");
  for (const offset of [0, -86400000, 86400000]) {
    const day = new Date(+created + offset).toISOString().slice(0, 10).split("-");
    const dir = join(base, ...day);
    const names = await readdir(dir).catch(() => []);
    const name = names.find(n => n.endsWith("-" + session + ".jsonl"));
    if (!name) continue;
    const stream = createReadStream(join(dir, name), { encoding: "utf8" });
    let turn;
    try {
      for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event.type === "event_msg" && event.payload.type === "task_started") turn = undefined;
        if (event.type === "turn_context") turn = event.payload;
        const userEvent = event.type === "event_msg" && event.payload.type === "user_message" &&
          event.payload.message?.startsWith(marker);
        const userInput = event.type === "response_item" && event.payload.role === "user" &&
          event.payload.content?.some(part => part.type === "input_text" && part.text?.startsWith(marker));
        if ((userInput || userEvent) && turn?.model && turn.effort && turn.turn_id)
          return { level: "turn", confirmed: "codex/" + turn.model + "@" + turn.effort,
                   turn_id: turn.turn_id, provider_session: session, observed_at: event.timestamp };
      }
    } finally { stream.destroy(); }
  }
  return null;
}

export async function evidence(agent, q) {
  const proof = agent.current()?.provider === "codex" && await codexTurn(agent, "[Workboard " + q.message_id + "]");
  return { requested: q.selection.selected, agent_id: agent.id, message_id: q.message_id,
           ...(proof || { level: "session", confirmed: actual(agent), observed_at: new Date().toISOString() }) };
}
