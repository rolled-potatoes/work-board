import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  copyText,
  ExternalLink,
  ScrollView,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import {
  card,
  detail,
  pickFolder,
  folderResult,
  project,
  rpc,
  run,
  stages,
  type Card,
  type Detail,
} from "../shared/board";

const names = {
  title: "카드 제목",
  instruction: "실행 지시",
  acceptance: "인수조건",
  why: "왜 하는가",
  what: "무엇을 만드는가",
  spec: "명세",
  decisions: "결정과 이유",
  links: "자료·파일 링크 (한 줄에 하나)",
};
const blank = {
  title: "",
  instruction: "",
  acceptance: "",
  why: "",
  what: "",
  spec: "",
  decisions: "",
  links: "",
};
const runMode: Record<string, string> = {
  plan: "기획",
  delegate: "개별 위임",
  batch: "일괄 위임",
  manual: "직접 수행",
  aggregate: "결과 취합",
};
const runState: Record<string, string> = {
  queued: "연결 대기",
  working: "진행 중",
  review: "검토 대기",
  accepted: "검증 완료",
  rejected: "반려",
  handed_off: "일괄 위임으로 인계",
  scope_changed: "하위 카드 삭제로 종료",
};
const split = (str: string) =>
  str
    .split("\n")
    .map((v) => v.trim())
    .filter(Boolean);

export function Board({ theme, layout, navigation, host }: PluginScreenProps) {
  const call = useRpc(rpc),
    c = theme.colors;
  const [archived, setArchived] = useState(false);
  const [projects, setProjects] = useState<(typeof project._output)[]>([]);
  const [pid, setPid] = useState(""),
    [cards, setCards] = useState<Card[]>([]),
    [tid, setTid] = useState("");
  const [t, setTask] = useState<Detail | null>(null),
    [draft, setDraft] = useState(blank);
  const [revision, setRevision] = useState(0),
    [deps, setDeps] = useState<string[]>([]);
  const [projectForm, setProjectForm] = useState<"create" | "edit" | null>(
      null,
    ),
    [title, setTitle] = useState(""),
    [cwd, setCwd] = useState("");
  const [workPaths, setWorkPaths] = useState<string[]>([]);
  const beginSelection = useRpc(pickFolder);
  const readSelection = useRpc(folderResult);
  const selectionVersion = useRef(0);
  useEffect(() => () => { selectionVersion.current++; }, []);
  async function openPicker(kind: "project" | "work", path: string) {
    const version = ++selectionVersion.current;
    await act(async () => {
      const id = await beginSelection({ kind, path });
      while (version === selectionVersion.current) {
        const paths = await readSelection({ id });
        if (version !== selectionVersion.current) return;
        if (paths) {
          if (!paths.length) return;
          if (kind === "project") setCwd(paths[0]);
          else setWorkPaths((old) => [...new Set([...old, ...paths])]);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    }, "");
  }
  const [newCard, setNewCard] = useState(false),
    [newProject, setNewProject] = useState(""),
    [newTitle, setNewTitle] = useState("");
  const [expandedRun, setExpandedRun] = useState("");
  const [expandedCompleted, setExpandedCompleted] = useState<Set<string>>(
    new Set(),
  );
  const [confirmDelete, setConfirmDelete] = useState("");
  const [msg, notice] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [result, setResult] = useState(""),
    [evidence, setEvidence] = useState(""),
    [urls, setUrls] = useState("");
  const [nonce, reload] = useState(0),
    lock = useRef(false),
    waiting = useRef(""),
    generation = useRef(0);
  const selected = useRef(""),
    editVersion = useRef(false);
  const openChat = useCallback(
    (agentId: string) => {
      if (!navigation) {
        notice("이 클라이언트에서 담당 대화를 열 수 없습니다.");
        return;
      }
      navigation.openAgent({ agentId, serverId: host.id, focusHost: true });
    },
    [navigation, host.id],
  );

  useEffect(() => {
    let alive = true,
      timer: ReturnType<typeof setTimeout>;
    async function load() {
      const g = ++generation.current;
      try {
        const ps = project
          .array()
          .parse(await call({ op: "project.list", args: { status: archived ? "archived" : "active" } }));
        const p = ps.find((v) => v.id === pid);
        const items = (await Promise.all((p ? [p] : ps).map(async (project) =>
          card.array().parse(await call({ op: "task.list", args: { project_id: project.id } })),
        ))).flat();
        const d = items.some((item) => item.id === tid)
          ? detail.parse(await call({ op: "task.show", args: { id: tid } }))
          : null;
        if (!alive || g !== generation.current) return;
        setProjects(ps);
        setCards(items);
        setTask(d);
        setError("");
        if ((p?.id ?? "") !== pid) {
          setPid(p?.id ?? "");
          choose("");
        } else if (tid && !d) {
          choose("");
        }
        if (d && (selected.current !== d.id || editVersion.current)) {
          selected.current = d.id;
          editVersion.current = false;
          setDraft({ ...d, links: d.links.join("\n") });
          setRevision(d.revision);
          setDeps(d.after);
          setResult("");
          setEvidence("");
          setUrls("");
        }
        const linked = d?.runs.find(
          (v) => v.id === waiting.current && v.agent_id,
        );
        if (
          linked?.agent_id &&
          !linked.deliveries.some((j) => j.phase !== "done")
        ) {
          waiting.current = "";
          openChat(linked.agent_id);
        }
      } catch (e) {
        if (alive) setError(String(e));
      } finally {
        if (alive) timer = setTimeout(load, 4000);
      }
    }
    void load();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [call, pid, tid, nonce, openChat, archived]);

  async function act(fn: () => Promise<void>, success = "저장했습니다.") {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      await fn();
      notice(success);
      reload((n) => n + 1);
    } catch (e) {
      notice(String(e));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  function choose(id: string) {
    selectionVersion.current++;
    waiting.current = "";
    selected.current = "";
    setTid(id);
    setTask(null);
    setNewCard(false);
    setProjectForm(null);
    setConfirmDelete("");
    setExpandedRun("");
    notice("");
  }
  function button(
    label: string,
    fn: () => void,
    key = label,
    expanded?: boolean,
    disabled = busy,
  ) {
    return (
      <Pressable
        key={key}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ disabled, expanded }}
        disabled={disabled}
        onPress={fn}
        style={{
          alignSelf: "flex-start",
          paddingVertical: 6,
          paddingHorizontal: 10,
          borderWidth: 1,
          borderColor: c.border,
          borderRadius: 6,
        }}
      >
        <Text style={{ color: c.foreground }}>{label}</Text>
      </Pressable>
    );
  }
  const line = (v: string, bold = false) => (
    <Text
      selectable
      style={{ color: c.foreground, fontWeight: bold ? "700" : "400" }}
    >
      {v}
    </Text>
  );
  function field(
    label: string,
    value: string,
    onChange: (v: string) => void,
    multi = false,
  ) {
    return (
      <View key={label} style={{ gap: 3 }}>
        {line(label)}
        <TextInput
          accessibilityLabel={label}
          value={value}
          onChangeText={onChange}
          multiline={multi}
          style={{
            color: c.foreground,
            borderWidth: 1,
            borderColor: c.border,
            borderRadius: 5,
            padding: 7,
            minHeight: multi ? 52 : 36,
          }}
        />
      </View>
    );
  }
  const row = { flexDirection: "row", flexWrap: "wrap", gap: 6 } as const;
  const box = {
    padding: 12,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: 8,
    gap: 8,
  };
  const gridRow = { flexDirection: "row", gap: 6 } as const;
  const projectCell = { ...box, width: 140 };
  const stageCell = { ...box, width: 200 };
  function completedToggle(scope: string, label: string, count: number) {
    const expanded = expandedCompleted.has(scope);
    return button(
      label + " " + count + "개 " + (expanded ? "접기" : "펼치기"),
      () =>
        setExpandedCompleted((prev) => {
          const next = new Set(prev);
          if (next.has(scope)) next.delete(scope);
          else next.add(scope);
          return next;
        }),
      scope,
      expanded,
    );
  }
  function deleteControl(
    kind: "프로젝트" | "카드",
    item: { id: string; title: string; parent_id?: string | null },
    remove: () => Promise<void>,
  ) {
    if (confirmDelete !== item.id) {
      return button(kind + " 삭제", () => setConfirmDelete(item.id));
    }
    const scope =
      kind === "프로젝트" ? "프로젝트와 소속 카드" : "카드와 하위 카드";
    return (
      <View style={{ gap: 6 }}>
        {line("‘" + item.title + "’ " + scope + ", 실행 기록을 삭제할까요?")}
        {item.parent_id &&
          line(
            "진행 중인 상위 실행이 있으면 종료됩니다. 다른 하위 카드의 담당은 유지됩니다.",
          )}
        <View style={row}>
          {button(
            "삭제 확인",
            () => void act(remove, kind + "를 삭제했습니다."),
          )}
          {button("삭제 취소", () => setConfirmDelete(""))}
        </View>
      </View>
    );
  }
  const saveProject = () =>
    act(async () => {
      const editing = projectForm === "edit";
      const p = project.parse(
        await call({
          op: editing ? "project.edit" : "project.create",
          args: { ...(editing ? { id: pid } : {}), title, cwd, work_paths: workPaths },
        }),
      );
      setPid(p.id);
      choose("");
      setProjectForm(null);
      setTitle("");
      setCwd("");
    });
  function resource(url: string, index: number) {
    return /^https?:\/\//i.test(url) ? (
      <ExternalLink key={index} href={url} onError={(e) => notice(String(e))}>
        {url}
      </ExternalLink>
    ) : (
      <View key={index}>
        {line(url)}
        {button(
          "경로 복사",
          () => void copyText(url).catch((e) => notice(String(e))),
        )}
      </View>
    );
  }
  const createCard = () =>
    act(async () => {
      if (!projects.some((p) => p.id === newProject)) throw new Error("소속 프로젝트를 선택하세요.");
      const args: Record<string, string> = { project_id: newProject, title: newTitle.trim() };
      if (tid) args.parent_id = tid;
      const d = card.parse(await call({ op: "task.create", args }));
      if (pid && pid !== d.project_id) setPid(d.project_id);
      choose(d.id);
      setNewTitle("");
    });
  function start(mode: string) {
    if (!t) return;
    void act(async () => {
      const last = t.runs.find((v) => v.mode !== "plan");
      const request_id = [t.id, mode, revision, last?.id ?? "first"].join("/");
      const r = run.parse(
        await call({
          op: "run.start",
          args: {
            task_id: t.id,
            mode,
            expected_revision: revision,
            request_id,
          },
        }),
      );
      if (mode === "plan") {
        waiting.current = r.id;
      }
    });
  }
  const active = t?.runs.find(
    (r) =>
      r.mode !== "plan" && ["queued", "working", "review"].includes(r.state),
  );
  const chosenProject = projects.find((p) => p.id === pid);
  const completedChildren =
    t?.children.filter((child) => child.status === "done") ?? [];
  const childButton = (ch: Card) =>
    button(ch.title + " · " + stages[ch.status], () => choose(ch.id), ch.id);
  const peers = t
    ? cards.filter((v) => v.project_id === t.project_id && v.id !== t.id && v.parent_id === t.parent_id)
    : [];
  const completedCandidate = (v: Card) =>
    v.status === "done" && !t?.after.includes(v.id);
  const completedPeers = peers.filter(completedCandidate);
  const dependencyButton = (v: Card) =>
    button(
      (deps.includes(v.id) ? "☑ " : "☐ ") + v.title,
      () =>
        setDeps((ids) =>
          ids.includes(v.id) ? ids.filter((id) => id !== v.id) : [...ids, v.id],
        ),
      v.id,
    );
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: c.surface0 }}
      contentContainerStyle={{ gap: 12, padding: layout.compact ? 12 : 22 }}
    >
      {line(chosenProject?.title ?? "전체 프로젝트", true)}
      <View style={row}>
        {button("전체 프로젝트", () => { setPid(""); choose(""); })}
        {projects.map((p) =>
          button(
            p.title,
            () => {
              setPid(p.id);
              choose("");
            },
            p.id,
          ),
        )}
        {button(archived ? "활성 프로젝트 보기" : "보관된 프로젝트", () => {
          choose("");
          setPid("");
          setProjects([]);
          setCards([]);
          setArchived(!archived);
        })}
        {!archived && button("프로젝트 만들기", () => {
          setConfirmDelete("");
          setWorkPaths([]);
          setProjectForm("create");
          setTitle("");
          setCwd("");
        })}
        {chosenProject &&
          button("프로젝트 편집", () => {
            setConfirmDelete("");
            setWorkPaths(chosenProject.work_paths);
            setProjectForm("edit");
            setTitle(chosenProject.title);
            setCwd(chosenProject.cwd || "");
          })}
      </View>
      {projectForm && (
        <View style={box}>
          {field("프로젝트 이름", title, setTitle)}
          {line("프로젝트 폴더 · " + (cwd || "전용 폴더 자동 생성"))}
          {button("프로젝트 폴더 선택", () => openPicker("project", cwd))}
          {!!cwd && button("선택 해제", () => setCwd(""))}
          {workPaths.map((path) => <View key={path} style={row}>
            {line(path)}
            {button("제거", () => setWorkPaths(workPaths.filter((p) => p !== path)))}
          </View>)}
          {button("작업 폴더 추가", () => openPicker("work", workPaths[workPaths.length - 1] || cwd))}
          <View style={row}>
            {button("프로젝트 저장", saveProject)}
            {projectForm === "edit" && chosenProject && button(archived ? "프로젝트 복원" : "프로젝트 보관", () =>
              void act(async () => {
                await call({ op: archived ? "project.restore" : "project.archive", args: { id: chosenProject.id } });
                choose("");
              }, archived ? "프로젝트를 복원했습니다." : "프로젝트를 보관하고 대기 중인 실행을 멈췄습니다.")
            )}
            {button("취소", () => {
              setProjectForm(null);
              setConfirmDelete("");
            })}
          </View>
          {projectForm === "edit" &&
            chosenProject &&
            deleteControl("프로젝트", chosenProject, async () => {
              await call({
                op: "project.delete",
                args: { id: chosenProject.id },
              });
              choose("");
              setPid(projects.find((p) => p.id !== chosenProject.id)?.id ?? "");
            })}
        </View>
      )}
      {chosenProject && line("프로젝트 폴더 · " + (chosenProject.cwd || "전용 작업 폴더"))}
      {chosenProject?.work_paths.map((path) => <View key={path}>{line("작업 폴더 · " + path)}</View>)}
      {Boolean(error || msg) && line(error || msg)}
      {tid && (
        <View style={row}>
          {button("보드로 돌아가기", () => choose(""))}
          {t?.parent_id && button("상위 카드 열기", () => choose(t.parent_id!))}
        </View>
      )}
      {projects.length > 0 &&
        (!tid || (t && !t.parent_id && t.status !== "done" && !active)) &&
        button(tid ? "하위 카드로 분할" : "카드 만들기", () => {
          setNewProject(t?.project_id ?? pid);
          setNewCard((v) => !v);
          setNewTitle("");
        })}
      {newCard && (
        <View style={box}>
          {line("소속 프로젝트 · " + (projects.find((p) => p.id === newProject)?.title ?? "선택하세요"))}
          {!tid && <View style={row}>
            {projects.map((p) => button((newProject === p.id ? "✓ " : "") + p.title, () => setNewProject(p.id), p.id))}
          </View>}
          {field("새 카드 제목", newTitle, setNewTitle)}
          {button("카드 추가", createCard, "create", undefined, busy || !newTitle.trim() || !projects.some((p) => p.id === newProject))}
        </View>
      )}
      {!tid && (
        <ScrollView horizontal>
          <View style={{ gap: 6 }}>
            <View style={gridRow}>
              <View style={projectCell}>{line("프로젝트", true)}</View>
              {Object.entries(stages).map(([key, label]) =>
                <View key={key} style={stageCell}>{line(label, true)}</View>)}
            </View>
            {projects.filter((p) => !pid || p.id === pid).map((p) => (
              <View key={p.id} style={gridRow}>
                <View style={projectCell}>{line(p.title, true)}</View>
                {Object.keys(stages).map((key) => {
                  const group = cards.filter((x) => x.project_id === p.id && !x.parent_id && x.status === key);
                  return <View key={key} style={stageCell}>
                    {key === "done" && group.length > 0 && completedToggle(p.id, "완료 카드", group.length)}
                    {(key !== "done" || expandedCompleted.has(p.id)) && group.map((task) => {
                      const children = cards.filter((child) => child.parent_id === task.id);
                      return <Pressable key={task.id} accessibilityRole="button" disabled={busy}
                        onPress={() => choose(task.id)} style={box}>
                        <Text style={{ color: c.foreground, fontWeight: "700" }}>{task.title}</Text>
                        {children.length > 0 && line("하위 " + children.filter((ch) => ch.status === "done").length + "/" + children.length + " 완료")}
                        {children.map((ch) => <Text key={ch.id} numberOfLines={1} style={{ color: c.foreground }}>
                          {stages[ch.status] + " · " + ch.title}
                        </Text>)}
                      </Pressable>;
                    })}
                  </View>;
                })}
              </View>
            ))}
          </View>
        </ScrollView>
      )}
      {t && (
        <View style={{ gap: 12 }}>
          {line(t.title + " · " + stages[t.status], true)}
          <View style={row}>
            {line("카드 ID · " + t.id)}
            {button(
              "ID 복사",
              () =>
                void copyText(t.id)
                  .then(() => notice("카드 ID를 복사했습니다."))
                  .catch((e) => notice(String(e))),
            )}
          </View>
          {line(
            "본문 v" +
              revision +
              (revision === t.revision ? "" : " · 새 판본 v" + t.revision),
          )}
          {t.status !== "done" ? (
            <View style={box}>
              {(Object.keys(names) as (keyof typeof names)[]).map((k) =>
                field(
                  names[k],
                  draft[k],
                  (v) => setDraft((d) => ({ ...d, [k]: v })),
                  k !== "title",
                ),
              )}
              <View style={row}>
                {button(
                  "본문 저장",
                  () =>
                    void act(async () => {
                      const args = {
                        ...Object.fromEntries(
                          Object.keys(names).map((k) => [
                            k,
                            draft[k as keyof typeof names],
                          ]),
                        ),
                        id: t.id,
                        links: split(draft.links),
                        expected_revision: revision,
                      };
                      await call({ op: "task.edit", args });
                      editVersion.current = true;
                    }),
                )}
                {button("저장된 본문 다시 읽기", () => {
                  editVersion.current = true;
                  reload((n) => n + 1);
                })}
              </View>
            </View>
          ) : (
            Object.keys(names).map((k) => (
              <View key={k}>
                {line(
                  names[k as keyof typeof names] +
                    " · " +
                    t[k as keyof typeof names],
                )}
              </View>
            ))
          )}
          {!archived && t.status !== "done" && !active && (
            <View style={row}>
              {["todo", "planning", "ready"].includes(t.status) &&
                button("기획 맡기기", () => start("plan"))}
              {["todo", "planning", "ready"].includes(t.status) &&
                button(
                  "실행 대기로",
                  () =>
                    void act(async () => {
                      await call({ op: "task.ready", args: { id: t.id } });
                    }),
                )}
              {button("직접 수행", () => start("manual"))}
              {t.children.length
                ? button("나머지 일괄 위임", () => start("batch"))
                : button("개별 위임", () => start("delegate"))}
              {t.parent_id &&
                button(
                  t.owner === "human" ? "사람 담당 해제" : "사람 담당 예약",
                  () =>
                    void act(async () => {
                      await call({
                        op: "task.assign",
                        args: {
                          id: t.id,
                          owner: t.owner === "human" ? "unassigned" : "human",
                        },
                      });
                    }),
                )}
            </View>
          )}
          {!archived && active?.mode === "manual" &&
            active.state === "working" &&
            t.children.length > 0 &&
            button("나머지 일괄 위임", () => start("batch"))}
          {t.children.filter((ch) => ch.status !== "done").map(childButton)}
          {completedChildren.length > 0 &&
            completedToggle(t.id, "완료된 하위 카드", completedChildren.length)}
          {expandedCompleted.has(t.id) && completedChildren.map(childButton)}
          {!active && t.status !== "done" && (
            <View style={box}>
              {line("선행 카드", true)}
              <View style={row}>
                {peers
                  .filter((v) => !completedCandidate(v))
                  .map(dependencyButton)}
                {completedPeers.length > 0 &&
                  completedToggle(
                    "deps:" + t.id,
                    "완료된 선행 후보",
                    completedPeers.length,
                  )}
                {expandedCompleted.has("deps:" + t.id) &&
                  completedPeers.map(dependencyButton)}
              </View>
              {button(
                "선후 관계 저장",
                () =>
                  void act(async () => {
                    await call({
                      op: "task.depend",
                      args: {
                        id: t.id,
                        after: deps,
                        expected_revision: revision,
                      },
                    });
                    editVersion.current = true;
                  }),
              )}
            </View>
          )}
          {active?.mode === "manual" &&
            active.state === "working" &&
            !t.children.length && (
              <View style={box}>
                {field("결과", result, setResult, true)}
                {field("확인한 근거", evidence, setEvidence, true)}
                {field("결과 링크", urls, setUrls, true)}
                {button(
                  "검토 요청",
                  () =>
                    void act(async () => {
                      await call({
                        op: "run.submit",
                        args: {
                          id: active.id,
                          result,
                          evidence,
                          result_links: split(urls),
                        },
                      });
                      setEvidence("");
                    }),
                )}
              </View>
            )}
          {active?.state === "review" && !active.batch_id && (
            <View style={box}>
              {line(active.result || "")}
              {line(active.evidence || "")}
              {field("검증 근거 또는 반려 사유", evidence, setEvidence, true)}
              <View style={row}>
                {["accept", "reject"].map((d) =>
                  button(
                    d === "accept" ? "검증 완료" : "반려",
                    () =>
                      void act(async () => {
                        await call({
                          op: "run.review",
                          args: { id: active.id, decision: d, note: evidence },
                        });
                      }),
                  ),
                )}
              </View>
            </View>
          )}
          {t.links.map(resource)}
          {t.runs.map((r) => (
            <View key={r.id} style={box}>
              {line(
                runMode[r.mode] +
                  " · " +
                  runState[r.state] +
                  " · v" +
                  r.snapshot.task.revision,
                true,
              )}
              {line(r.id)}
              {r.agent_id &&
                button("담당 대화 열기", () => openChat(r.agent_id!))}
              {[r.result, r.evidence, r.review_note]
                .filter(Boolean)
                .map((v, i) => (
                  <View key={i}>{line(v!)}</View>
                ))}
              {r.links.map(resource)}
              {button(
                expandedRun === r.id ? "명세 접기" : "당시 명세 보기",
                () => setExpandedRun(expandedRun === r.id ? "" : r.id),
              )}
              {expandedRun === r.id &&
                line(JSON.stringify(r.snapshot, null, 2))}
              {r.deliveries.some((j) => j.error) && (
                <>
                  {line(
                    r.deliveries
                      .map((j) => j.error)
                      .filter(Boolean)
                      .join("\n"),
                  )}
                  {button(
                    "같은 실행 재연결",
                    () =>
                      void act(async () => {
                        await call({ op: "run.resume", args: { id: r.id } });
                      }),
                  )}
                </>
              )}
            </View>
          ))}
          {deleteControl("카드", t, async () => {
            await call({
              op: "task.delete",
              args: { id: t.id, expected_revision: revision },
            });
            choose(t.parent_id ?? "");
          })}
        </View>
      )}
    </ScrollView>
  );
}
