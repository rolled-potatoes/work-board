import { createPaseoApi } from "@getpaseo/client";
import { inspectResult } from "./result.mjs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { evidence, queueState, sendSelected } from "./model.mjs";
import { modelCatalog, supported, PreSendRefusal } from "./catalog.mjs";
import { recoveredCreation } from "./creation.mjs";
import { connect } from "./connection.mjs";

function outputSchema(mode) {
  const string = { type: "string" };
  const properties =
    mode === "batch"
      ? {
          run_id: string,
          decision: { type: "string", enum: ["accept", "reject"] },
          note: string,
        }
      : {
          run_id: string,
          result: string,
          evidence: string,
          links: { type: "array", items: string },
        };
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

async function resolveProvider(paseo, selection, cwd) {
  if (selection.includes("/")) return selection;
  const catalog = await paseo.providers.listModels(selection, { cwd });
  const models = (catalog.models ?? []).filter((m) => m.isSelectable !== false);
  const model = models.find((m) => m.isDefault) ?? models[0];
  if (!model)
    throw new Error(
      catalog.error ?? `사용 가능한 모델이 없습니다: ${selection}`,
    );
  return `${selection}/${model.id}`;
}

async function exchange(paseo, q) {
  if (q.op === "catalog")
    return { run_id: q.run_id, agent_id: q.agent_id, catalog: await modelCatalog(paseo, q.cwd, q.providers) };
  if (q.op === "resolve")
    return {
      run_id: q.run_id,
      agent_id: q.agent_id,
      provider: await resolveProvider(paseo, q.provider, q.cwd),
    };
  let agent = paseo.agents.ref(q.agent_id);
  let expectedWorkspace;
  if (q.op === "create" && !q.existing_chat && q.batch_id) {
    const coordinator = paseo.agents.ref(q.batch_id);
    await coordinator.refresh();
    if (!coordinator.workspaceId || coordinator.metadata?.["workboard.run"] !== q.batch_id)
      throw new Error("일괄 위임 대화의 워크스페이스를 확인할 수 없습니다.");
    expectedWorkspace = coordinator.workspaceId;
  }
  const queue = (id, message) => queueState(id, message, home);
  if (q.op === "create" && !q.existing_chat && !(q.selection && await recoveredCreation(daemon, agent, q, queue))) {
    const env = { WORKBOARD_DB: q.db, WORKBOARD_RUN_ID: q.run_id, WORKBOARD_PASEO_HOME: home };
    const selected = q.selection && await supported(paseo, q.selection.selected, q.cwd);
    const provider = selected ? selected.provider + "/" + selected.model : await resolveProvider(paseo, q.provider, q.cwd);
    // Retry the whole persisted create-and-initial-prompt operation, including its daemon receipt.
    const options = {
      agentId: q.agent_id,
      idempotencyKey: q.run_id,
      clientMessageId: q.message_id,
      title: q.title,
      config: {
        provider,
        ...(selected ? { thinkingOptionId: selected.effort } : {}),
        ...(provider.startsWith("codex/") ? { modeId: "auto-review" } : {}),
        // Unattended Workboard sessions must not stop on Claude's default "Always Ask" mode.
        ...(provider.startsWith("claude/") ? { modeId: "bypassPermissions" } : {}),
        ...((q.use_mcp ?? true)
          ? {
              mcpServers: {
                workboard: {
                  type: "stdio",
                  command: q.command,
                  args: ["mcp", "--as-run", q.run_id],
                  env,
                },
              },
            }
          : {}),
      },
      metadata: { "workboard.run": q.run_id },
      env,
      ...(q.mode === "plan" ? {} : { outputSchema: outputSchema(q.mode) }),
      ...(q.prompt ? { prompt: q.prompt } : {}),
    };
    if (expectedWorkspace) {
      agent = await paseo.workspaces.ref(expectedWorkspace).agents.create(options);
    } else {
      agent = await paseo.agents.create({ ...options, cwd: q.cwd });
    }
  }
  const actual = await agent.refresh();
  if (
    !actual ||
    agent.id !== q.agent_id ||
    (expectedWorkspace && agent.workspaceId !== expectedWorkspace) ||
    (!["decision", "remind"].includes(q.op) && !q.existing_chat && agent.metadata?.["workboard.run"] !== q.run_id)
  ) {
    throw new Error("Paseo 에이전트의 실제 실행 연결이 일치하지 않습니다.");
  }
  if (q.op === "create" && q.workspace_title) {
    if (!agent.workspaceId) throw new Error("일괄 위임 워크스페이스가 없습니다.");
    await paseo.workspaces.ref(agent.workspaceId).setTitle(q.workspace_title);
  }
  const reply = {
    run_id: q.run_id,
    agent_id: agent.id,
    chat_url: `paseo://h/${encodeURIComponent(agent.address.serverId)}/agent/${encodeURIComponent(agent.id)}`,
  };
  if (q.existing_chat && (reply.chat_url !== q.existing_chat || agent.archivedAt || agent.status === "closed"))
    throw new Error("배정받은 기존 PO 대화 주소와 상태를 확인하세요.");
  if (q.selection && (q.op === "notify" || (q.op === "create" && q.existing_chat))) {
    await sendSelected(paseo, daemon, agent, q, queue);
    await agent.refresh();
  } else if (q.op === "decision") {
    if (reply.chat_url !== q.chat_url || agent.archivedAt || agent.status === "closed")
      throw new Error("질문을 올린 대화가 닫혔거나 보관됐습니다. 대화의 주소와 상태를 확인하세요.");
    await agent.send(q.prompt, {
      messageId: q.message_id,
      activeTurnBehavior: "queue",
    });
    reply.delivered = true;
  } else if (q.op === "archive") {
    if (reply.chat_url !== q.chat_url)
      throw new Error("이 실행에 기록된 Paseo 호스트와 대화 주소가 다릅니다.");
    if (!agent.archivedAt) {
      if (agent.status !== "idle" || agent.activeTurn || agent.pendingPermissions?.length ||
          agent.current()?.backgroundWork?.count)
        throw new Error("작업 중이거나 유휴 상태를 확인할 수 없는 세션입니다.");
      await agent.refresh();
      if (!agent.archivedAt && (agent.status !== "idle" || agent.activeTurn || agent.pendingPermissions?.length ||
          agent.current()?.backgroundWork?.count))
        throw new Error("대화가 끝난 뒤 다시 시도하세요.");
    }
    reply.archived_at = agent.archivedAt || (await agent.archive()).archivedAt;
  } else if (q.op === "notify") {
    await agent.send(q.prompt, {
      messageId: q.message_id,
      activeTurnBehavior: "queue",
    });
  } else if (q.op === "observe") {
    const finish = await agent.waitForFinish(700);
    Object.assign(reply, { status: finish.status, error: finish.error });
    if (finish.status === "permission")
      reply.error = "담당 대화에서 권한 요청을 확인하세요.";
    if (finish.status === "idle") {
      const found = inspectResult(finish.lastMessage, q.mode, q.subject_id);
      reply.output = found?.value ?? null;
      if (found?.problem) {
        reply.output_problem = found.problem;
        reply.output_digest = createHash("sha256").update(finish.lastMessage).digest("hex");
      }
    }
  } else if (q.op === "remind") {
    // Correction or escalation message to an existing chat. No model change.
    if (q.chat_url && reply.chat_url !== q.chat_url)
      throw new Error("알림을 보낼 대화 주소가 다릅니다.");
    if (agent.archivedAt || agent.status === "closed")
      throw new Error("알림을 보낼 대화가 닫혀 있습니다.");
    await agent.send(q.prompt, { messageId: q.message_id, activeTurnBehavior: "queue" });
    reply.delivered = true;
  }
  if (q.selection) reply.model_evidence = await evidence(agent, q);
  return reply;
}

let home, daemon, paseo, request;
try {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  request = JSON.parse(input);
  home = request.executor_home || process.env.WORKBOARD_PASEO_HOME || process.env.PASEO_HOME || join(homedir(), ".paseo");
  daemon = await connect(home);
  paseo = createPaseoApi(daemon);
  console.log(JSON.stringify(await exchange(paseo, request)));
} catch (e) {
  if (e instanceof PreSendRefusal) {
    console.log(JSON.stringify({ agent_id: request.agent_id, run_id: request.run_id, refused: e.message }));
  } else {
    console.error(e.message);
    process.exitCode = 1;
  }
} finally {
  await paseo?.dispose();
  await daemon?.close();
}
