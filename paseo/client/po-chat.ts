import { getPaseoClient, type PluginScreenProps } from "@getpaseo/plugin/client";
import { decisionDestination } from "../shared/decision-inbox";

export async function openPoChat(
  destination: NonNullable<ReturnType<typeof decisionDestination>>,
  navigation: PluginScreenProps["navigation"],
  beforeOpen?: () => (() => void),
) {
  if (typeof navigation?.openAgent !== "function")
    throw new Error("이 화면에서는 PO 대화 이동을 사용할 수 없습니다.");

  const { serverId, agentId } = destination;
  const snapshot = await getPaseoClient(serverId).agents.ref(agentId).refresh()
    .catch((error) => {
      throw new Error("저장된 호스트에서 대화를 조회하지 못했습니다. " + String(error));
    });
  if (snapshot?.agent.id !== agentId)
    throw new Error("저장된 호스트에서 등록된 PO 대화를 찾을 수 없습니다.");
  // The navigation contract does not guarantee read-only opening for archived agents.
  if (snapshot.agent.archivedAt)
    throw new Error("보관된 PO 대화입니다. 이 화면에서 보관 상태로 열 수 없습니다.");

  const cancelReturn = beforeOpen?.();
  try {
    await navigation.openAgent(destination);
  } catch (error) {
    cancelReturn?.();
    throw new Error("PO 대화로 이동하지 못했습니다. " + String(error));
  }
}
