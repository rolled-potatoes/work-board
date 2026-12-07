import type { PaseoAgent, PaseoApi } from "@getpaseo/client";

export type Permission = PaseoAgent["pendingPermissions"][number];
type Action = NonNullable<Permission["actions"]>[number];
type Agents = PaseoApi["agents"];
export type Pending = { agentId: string; title: string; request: Permission };

export function permissionKey(item: Pending) {
  return JSON.stringify([item.agentId, item.request.id]);
}

const nonempty = (value: unknown): value is string => typeof value === "string" && !!value.trim();

export function describe(request: Permission) {
  const { detail, input } = request;
  const plan = [request.metadata?.planText, input?.plan, detail?.type === "plan" && detail.text].find(nonempty);
  const target = detail?.type === "shell" ? detail.command
    : detail?.type === "edit" || detail?.type === "read" || detail?.type === "write" ? detail.filePath
    : detail?.type === "search" ? detail.query : detail?.type === "fetch" ? detail.url : undefined;
  const knownInput = [input?.command, input?.file_path, input?.filePath, input?.url, input?.query].find(nonempty);
  const cwd = detail?.type === "shell" && nonempty(detail.cwd) ? detail.cwd
    : nonempty(input?.cwd) ? input.cwd : undefined;
  const actionable = request.kind === "plan" ? !!plan
    : request.kind === "tool" && (nonempty(target) || !!knownInput);
  const supplied = request.actions;
  const validActions = !supplied?.length || (new Set(supplied.map(a => a.id)).size === supplied.length
    && supplied.every(a => nonempty(a.id) && nonempty(a.label) && (a.behavior === "deny" || a.behavior === "allow")));
  const actions: Action[] = !actionable || !validActions ? [] : supplied?.length ? supplied : [
    { id: "reject", label: "거부", behavior: "deny", variant: "danger" },
    { id: "accept", label: request.kind === "plan" ? "구현" : "수락", behavior: "allow", variant: "primary" },
  ];
  const context = Object.fromEntries(Object.entries(request.metadata ?? {}).filter(
    ([key]) => !["itemId", "threadId", "turnId", "planText"].includes(key)));
  const displayedTarget = target || knownInput;
  const targetFields = ["command", "filePath", "file_path", "url", "query"];
  function remaining(value: object | undefined, fromDetail = false) {
    const entries = Object.entries(value ?? {}).filter(([key, v]) => {
      if (v == null || (fromDetail && key === "type")) return false;
      if (key === "cwd" && v === cwd) return false;
      if ((key === "plan" || (fromDetail && key === "text" && detail?.type === "plan")) && v === plan) return false;
      return !(targetFields.includes(key) && v === displayedTarget);
    });
    return entries.length ? JSON.stringify(Object.fromEntries(entries), null, 2) : undefined;
  }
  const sections = [
    remaining(detail, true), remaining(input),
    request.suggestions?.length ? JSON.stringify(request.suggestions, null, 2) : undefined,
    Object.keys(context).length ? JSON.stringify(context, null, 2) : undefined,
  ].filter(nonempty);
  return { actions, details: [...new Set(sections)].join("\n\n"), target: displayedTarget, cwd, plan };
}

export async function listPending(agents: Agents): Promise<Pending[]> {
  const items = new Map<string, Pending>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const { entries, pageInfo } = await agents.list({ filter: { includeBackground: true }, page: { limit: 100, cursor } });
    for (const { agent } of entries) {
      for (const request of agent.pendingPermissions) {
        const item = { agentId: agent.id, title: agent.title || agent.id, request };
        items.set(permissionKey(item), item);
      }
    }
    if (!pageInfo.hasMore) break;
    if (!pageInfo.nextCursor || cursors.has(pageInfo.nextCursor)) throw new Error("대화 목록의 다음 페이지를 확인할 수 없습니다.");
    cursor = pageInfo.nextCursor;
    cursors.add(cursor);
  } while (cursor);
  return Array.from(items.values());
}

export type Check = { item?: Pending; message: string; blocked?: boolean };
const gone = "더 이상 대기 중인 요청이 아닙니다.";

export async function checkPermission(agents: Agents, shown: Pending, actionId?: string,
  active = () => true): Promise<Check> {
  const handle = agents.ref(shown.agentId);
  const read = async () => {
    const snapshot = await handle.refresh();
    const agent = snapshot?.agent;
    if (agent && agent.id !== shown.agentId) throw new Error("출처 대화를 확인할 수 없습니다.");
    const request = agent?.pendingPermissions.find(p => p.id === shown.request.id);
    return agent && request ? { agentId: agent.id, title: agent.title || agent.id, request } : undefined;
  };
  const current = await read();
  if (!current) return { message: gone };
  if (!actionId) return { item: current, message: "현재 대기 중입니다." };
  if (JSON.stringify(current.request) !== JSON.stringify(shown.request))
    return { item: current, message: "요청이 변경되었습니다. 내용을 확인하고 다시 선택하세요." };
  const action = describe(current.request).actions.find(a => a.id === actionId);
  if (!active() || !action) return { item: current, message: "현재 선택할 수 없는 응답입니다." };
  let failure = "";
  try {
    const response = action.behavior === "allow"
      ? { behavior: "allow" as const, selectedActionId: action.id }
      : { behavior: "deny" as const, selectedActionId: action.id, message: "Denied by user" };
    await handle.respondToPermission({ requestId: shown.request.id, response });
  } catch (e) {
    failure = "응답 전송 오류 · " + String(e) + "\n";
  }
  try {
    const item = await read();
    return { item, message: failure + (item ? "응답 결과를 확인할 수 없습니다. 아직 대기 중입니다." : gone), blocked: !!item };
  } catch (e) {
    return { item: current, blocked: true, message: failure + "응답 결과를 확인할 수 없습니다. 상태를 다시 확인하세요. " + String(e) };
  }
}
