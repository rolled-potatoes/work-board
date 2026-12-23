import type { PaseoAgent, PaseoApi } from "@getpaseo/client";

type Agents = Pick<PaseoApi["agents"], "list">;
type Filter = NonNullable<NonNullable<Parameters<PaseoApi["agents"]["list"]>[0]>["filter"]>;

/** Every page of the host's conversations. */
export async function listAgents(agents: Agents, filter: Filter): Promise<PaseoAgent[]> {
  const found: PaseoAgent[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const { entries, pageInfo } = await agents.list({ filter, page: { limit: 100, cursor } });
    for (const { agent } of entries) found.push(agent);
    if (!pageInfo.hasMore) break;
    if (!pageInfo.nextCursor || cursors.has(pageInfo.nextCursor)) throw new Error("대화 목록의 다음 페이지를 확인할 수 없습니다.");
    cursor = pageInfo.nextCursor;
    cursors.add(cursor);
  } while (cursor);
  return found;
}

/** Archived conversations count too: a card they left behind may still wait for an answer. */
export async function workspaceAgentIds(agents: Agents, workspaceId: string) {
  const found = await listAgents(agents, { workspaceId, includeArchived: true, includeBackground: true });
  // A host that does not know the workspace filter returns every conversation.
  return found.filter((agent) => agent.workspaceId === workspaceId).map((agent) => agent.id);
}
