import { messageReceived } from "./model.mjs";

// Observe the durable creation operation without submitting a create or a prompt.
async function creationReceipt(daemon, key) {
  const watch = daemon.observe("creation.subscribe.response",
    { type: "creation.subscribe.request", kind: "agent", idempotencyKey: key });
  try {
    const { snapshot } = await watch.ready;
    if (snapshot !== null && (snapshot?.kind !== "agent" || snapshot.idempotencyKey !== key))
      throw new Error("생성 영수증의 실행 ID가 다릅니다.");
    return snapshot;
  } finally {
    await watch.release();
  }
}

export async function recoveredCreation(daemon, agent, q, queue) {
  const receipt = await creationReceipt(daemon, q.run_id);
  const found = await agent.refresh();
  if (!receipt && !found) return false;
  if (!found || agent.metadata?.["workboard.run"] !== q.run_id ||
      (receipt?.agentId && receipt.agentId !== agent.id))
    throw new Error("생성 결과 확인 대기: 원래 실행의 대화를 확인할 수 없습니다.");
  if (q.prompt) {
    if (await messageReceived(daemon, agent.id, q.message_id, queue)) return true;
    throw new Error("생성 결과 확인 대기: 원래 대화의 최초 배정 메시지를 확인할 수 없습니다.");
  }
  if (receipt?.phase === "completed") return true;
  throw new Error("생성 결과 확인 대기: 최초 생성의 완료 영수증을 기다립니다.");
}
