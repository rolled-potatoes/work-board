// Reads JSON requests from stdin: send a saved answer to its session, or list the host's models.
import { createInterface } from "node:readline";
import { createPaseoApi } from "@getpaseo/client";
import { modelCatalog } from "./catalog.mjs";
import { connect } from "./connection.mjs";

async function exchange(paseo, q) {
  if (q.op === "catalog") return { agent_id: q.agent_id, catalog: await modelCatalog(paseo, q.cwd, q.providers) };
  if (q.op !== "decision") throw new Error("알 수 없는 요청입니다: " + q.op);
  const agent = paseo.agents.ref(q.agent_id);
  const actual = await agent.refresh();
  if (!actual || agent.id !== q.agent_id) throw new Error("Paseo에서 세션을 찾을 수 없습니다.");
  const chat_url = `paseo://h/${encodeURIComponent(agent.address.serverId)}/agent/${encodeURIComponent(agent.id)}`;
  if (chat_url !== q.chat_url) throw new Error("저장된 주소와 다른 호스트의 세션입니다.");
  if (agent.archivedAt) throw new Error("질문을 올린 세션이 보관됐습니다. 세션을 다시 열거나 새 세션으로 교체하세요.");
  // Paseo unloads a resting session and reports it as closed. A message opens it again.
  await agent.send(q.prompt, { messageId: q.message_id, activeTurnBehavior: "queue" });
  return { agent_id: agent.id, chat_url, delivered: true };
}

const stream = process.argv.includes("--stream");
let daemon, paseo;
try {
  daemon = await connect(process.env.WORKBOARD_PASEO_HOME || process.env.PASEO_HOME);
  paseo = createPaseoApi(daemon);
  if (stream) {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      let id = null;
      try {
        const req = JSON.parse(line);
        if (!req || typeof req !== "object") throw new Error("JSON 객체가 필요합니다.");
        id = req.id ?? null;
        console.log(JSON.stringify({ id, result: await exchange(paseo, req) }));
      } catch (e) {
        console.log(JSON.stringify({ id, error: e instanceof Error ? e.message : String(e) }));
        // Recycle the daemon connection after any error so subsequent items never reuse a stale socket.
        break;
      }
    }
  } else {
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    console.log(JSON.stringify(await exchange(paseo, JSON.parse(input))));
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
} finally {
  await paseo?.dispose();
  await daemon?.close();
}
