import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, Text, View, type ScrollView as NativeScrollView, type ScrollViewProps } from "react-native";
import {
  copyText,
  ExternalLink,
  ScrollView,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import {
  card,
  cleanupCandidates,
  detail,
  pickFolder,
  folderResult,
  grades,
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
  grade: "" as Card["grade"],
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
const gradeLabel = (grade: Card["grade"]) => "작업 등급 · " + (grade || "미지정");

type Visit = { id: string; x: number; y: number; expandedRun: string; sections?: Record<string, boolean> };
const visit = (id: string): Visit => ({ id, x: 0, y: 0, expandedRun: "" });

function ReadingScroll({ page, horizontal, ...props }: ScrollViewProps & { page: Visit }) {
  const scroll = useRef<NativeScrollView>(null);
  const axis = horizontal ? "x" : "y";
  const initial = useRef(page[axis]);
  return (
    <ScrollView {...props} ref={scroll} horizontal={horizontal} scrollEventThrottle={16}
      onContentSizeChange={() => {
        if (initial.current && scroll.current) {
          scroll.current.scrollTo({ [axis]: initial.current, animated: false });
          initial.current = 0;
        }
      }}
      onScroll={({ nativeEvent }) => { page[axis] = nativeEvent.contentOffset[axis]; }}
    />
  );
}

function activeRun(task: Detail) {
  return task.runs.find((r) => r.mode !== "plan" && ["queued", "working", "review"].includes(r.state));
}

export function Board({ theme, layout, navigation, host }: PluginScreenProps) {
  const call = useRpc(rpc),
    c = theme.colors;
  const [archived, setArchived] = useState(false);
  const [projects, setProjects] = useState<(typeof project._output)[]>([]);
  const [pid, setPid] = useState(""),
    [cards, setCards] = useState<Card[]>([]);
  const [t, setTask] = useState<Detail | null>(null),
    [draft, setDraft] = useState(blank);
  const [parentDetail, setParentDetail] = useState<Detail | null>(null);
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
  const [cleanup, setCleanup] = useState<{ id: string; trees: typeof cleanupCandidates._output; selected: string[] } | null>(null);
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
  const [page, setPage] = useState(() => visit(""));
  const [sections, setSections] = useState<Record<string, boolean>>({});
  const tid = page.id;
  const trail = useRef<Visit[]>([]);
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
        const item = items.find((v) => v.id === tid);
        const readDetail = async (id: string) => detail.parse(await call({ op: "task.show", args: { id } }));
        const [d, parent] = await Promise.all([
          item ? readDetail(item.id) : null,
          item?.parent_id && !layout.compact ? readDetail(item.parent_id) : null,
        ]);
        if (!alive || g !== generation.current) return;
        setProjects(ps);
        setCards(items);
        setTask(d);
        setParentDetail(parent ?? d);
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
  }, [call, pid, tid, nonce, openChat, archived, layout.compact]);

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
  function openCard(id: string) {
    if (id === tid) return;
    if (!tid || layout.compact) trail.current.push({ ...page, expandedRun, sections: { ...sections, actions: false } });
    selectPage(visit(id));
  }
  function back() {
    selectPage(trail.current.pop() ?? visit(""));
  }
  function choose(id: string) {
    trail.current = [];
    selectPage(visit(id));
  }
  function selectPage(next: Visit) {
    const id = next.id;
    setSections(next.sections ?? {});
    setPage(next);
    generation.current++;
    if (id === tid) reload((n) => n + 1);
    selectionVersion.current++;
    waiting.current = "";
    selected.current = "";
    setTask(null);
    setNewCard(false);
    setProjectForm(null);
    setConfirmDelete("");
    setCleanup(null);
    setExpandedRun(next.expandedRun);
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
  function disclosure(key: string, label: string) {
    return button(label, () => setSections((current) => ({ ...current, [key]: !current[key] })),
      key, Boolean(sections[key]));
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
    showLabel = true,
  ) {
    return (
      <View key={label} style={{ gap: 3 }}>
        {showLabel && line(label)}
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
      openCard(d.id);
      setNewTitle("");
    });
  function start(mode: string, target = t, targetRevision = revision) {
    if (!target) return;
    void act(async () => {
      const last = target.runs.find((v) => v.mode !== "plan");
      const request_id = [target.id, mode, targetRevision, last?.id ?? "first"].join("/");
      const r = run.parse(
        await call({
          op: "run.start",
          args: {
            task_id: target.id,
            mode,
            expected_revision: targetRevision,
            request_id,
          },
        }),
      );
      if (mode === "plan") {
        waiting.current = r.id;
      }
    });
  }
  const active = t && activeRun(t);
  const mobileParent = t?.parent_id ? cards.find((item) => item.id === t.parent_id) : undefined;
  function bodyField(key: keyof typeof names) {
    if (!t) return null;
    const folded = t.parent_id && (key === "spec" || key === "decisions");
    const label = folded ? (key === "spec" ? "상세 명세" : "결정 이유") : names[key];
    return <View key={key}>
      {folded && disclosure(key, label)}
      {(!folded || sections[key]) && (t.status === "done"
        ? line((folded ? "" : label + " · ") + t[key])
        : field(label, draft[key], (value) => setDraft((d) => ({ ...d, [key]: value })), key !== "title", !folded))}
    </View>;
  }
  const chosenProject = projects.find((p) => p.id === pid);
  const completedChildren =
    t?.children.filter((child) => child.status === "done") ?? [];
  const childButton = (ch: Card) =>
    button(ch.title + " · " + stages[ch.status] + " · " + gradeLabel(ch.grade), () => openCard(ch.id), ch.id);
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
  const taskProjectId = t?.project_id ?? cards.find((item) => item.id === tid)?.project_id;
  const taskProject = projects.find((p) => p.id === taskProjectId);
  const desktop = Boolean(tid) && !layout.compact;
  const entry = cards.find((v) => v.id === tid);
  const parent = parentDetail?.id === (entry?.parent_id ?? tid) ? parentDetail : null;
  const parentRun = parent && activeRun(parent);
  const dependenciesDone = (card: Card) => card.after.every((id) => cards.some((v) => v.id === id && v.status === "done"));
  const executable = (card: Card) => Boolean(card.instruction && card.acceptance);
  const remaining = parent?.children.filter((v) => ["todo", "planning", "ready"].includes(v.status) && !["human", "individual"].includes(v.owner ?? "")) ?? [];
  const batchAvailable = parent && !archived && parent.status !== "done" && dependenciesDone(parent)
    && (!parentRun || (parentRun.mode === "manual" && parentRun.state === "working"))
    && remaining.length > 0 && remaining.every(executable);
  const delegateAvailable = t && !archived && !t.children.length && t.status !== "done" && !active
    && t.owner !== "human" && executable(t) && dependenciesDone(t)
    && (!t.parent_id || (parent && dependenciesDone(parent) && (parentRun?.mode !== "batch" || t.owner === "individual")));
  const body = <>
      {!tid && <>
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
      </>}
      {Boolean(error || msg) && line(error || msg)}
      {mobileParent && layout.compact && <View style={{ gap: 6 }}>
        {disclosure("parent", mobileParent.title)}
        {sections.parent && <View style={box}>
          {line("목표", true)}
          {line(mobileParent.what || mobileParent.instruction || "미입력")}
          {!!mobileParent.why && line(mobileParent.why)}
          {line("인수조건", true)}
          {line(mobileParent.acceptance || "미입력")}
          {button("상위 카드 열기", () => openCard(mobileParent.id))}
        </View>}
      </View>}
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
        <ReadingScroll page={page} horizontal>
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
                      return <View key={task.id} style={box}>
                        {button(task.title, () => openCard(task.id), task.id)}
                        {line(gradeLabel(task.grade))}
                        {children.length > 0 && line("하위 " + children.filter((ch) => ch.status === "done").length + "/" + children.length + " 완료")}
                        {children.map((ch) => <Pressable key={ch.id} accessibilityRole="button"
                          accessibilityLabel={ch.title + " · " + gradeLabel(ch.grade)} disabled={busy} onPress={() => openCard(ch.id)}>
                          {line(stages[ch.status] + " · " + ch.title)}
                          {line(gradeLabel(ch.grade))}
                        </Pressable>)}
                      </View>;
                    })}
                  </View>;
                })}
              </View>
            ))}
          </View>
        </ReadingScroll>
      )}
      {t && (
        <View style={{ gap: 12 }}>
          {!desktop && line(t.title + " · " + stages[t.status], true)}
          {desktop && !t.parent_id && <View style={box}>
            {line(names.spec, true)}{line(t.spec || "—")}
            {line(names.decisions, true)}{line(t.decisions || "—")}
          </View>}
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
          {line(gradeLabel(t.grade), true)}
          <View style={box}>
            {(Object.keys(names) as (keyof typeof names)[]).map(bodyField)}
            {t.status !== "done" && (
              <View accessibilityRole="radiogroup" accessibilityLabel="작업 등급" style={{ gap: 6 }}>
                {line("작업 등급 선택")}
                <View style={row}>
                  {grades.map((grade) => {
                    const checked = draft.grade === grade;
                    return (
                      <Pressable key={grade} accessibilityRole="radio" accessibilityLabel={grade || "미지정"}
                        aria-checked={checked}
                        accessibilityState={{ checked, disabled: busy }} disabled={busy}
                        onPress={() => setDraft((current) => ({ ...current, grade }))}
                        style={{ paddingVertical: 6, paddingHorizontal: 10, borderWidth: 1, borderColor: c.border, borderRadius: 6 }}>
                        {line((checked ? "✓ " : "") + (grade || "미지정"), checked)}
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            )}
            {t.status !== "done" && (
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
                        grade: draft.grade,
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
            )}
          </View>
          {t.status === "done" && (cleanup?.id !== t.id
            ? button("세션·워크트리 정리", () => void act(async () => {
                const trees = cleanupCandidates.parse(await call({ op: "task.cleanupPreview", args: { id: t.id } }));
                setCleanup({ id: t.id, trees, selected: [] });
              }, ""))
            : <View style={box}>
                {line("세션 보관 및 워크트리 정리", true)}
                {!cleanup.trees.length && line("결과 파일에서 찾은 워크트리가 없습니다.")}
                {cleanup.trees.map((tree) => {
                  const checked = cleanup.selected.includes(tree.path);
                  return <View key={tree.path}>
                    <Pressable accessibilityRole="checkbox" accessibilityState={{ checked }} disabled={busy}
                      onPress={() => setCleanup({ ...cleanup, selected: checked
                        ? cleanup.selected.filter((path) => path !== tree.path) : [...cleanup.selected, tree.path] })}>
                      {line((checked ? "☑ " : "☐ ") + tree.path)}
                    </Pressable>
                    {line("함께 참조한 카드 · " + (tree.shared.map((card) => card.title + " (" + card.id + ")").join(", ") || "없음"))}
                  </View>;
                })}
                {button(cleanup.selected.length ? "세션 보관 및 선택한 워크트리 정리" : "세션만 보관", () => void act(async () => {
                  try {
                    await call({ op: "task.cleanup", args: { id: t.id, worktrees: cleanup.selected } });
                  } finally {
                    setCleanup(null);
                  }
                }, "정리를 마쳤습니다."))}
                {button("취소", () => setCleanup(null))}
              </View>)}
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
              {t.can_start_manual && t.revision === revision && <View style={{ gap: 6 }}>
                {disclosure("actions", "추가 작업")}
                {sections.actions && button("직접 수행", () => start("manual"))}
              </View>}
              {!desktop && (t.children.length
                ? button("나머지 일괄 위임", () => start("batch"))
                : button("개별 위임", () => start("delegate")))}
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
          {!desktop && !archived && active?.mode === "manual" &&
            active.state === "working" &&
            t.children.length > 0 &&
            button("나머지 일괄 위임", () => start("batch"))}
          {!desktop && t.children.filter((ch) => ch.status !== "done").map(childButton)}
          {!desktop && completedChildren.length > 0 &&
            completedToggle(t.id, "완료된 하위 카드", completedChildren.length)}
          {!desktop && expandedCompleted.has(t.id) && completedChildren.map(childButton)}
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
          {t.parent_id && disclosure("history", "지난 실행 이력")}
          {t.parent_id && sections.history && !t.runs.some((r) => r.id !== active?.id) && line("지난 실행이 없습니다.")}
          {t.runs.filter((r) => !t.parent_id || r.id === active?.id || sections.history).map((r) => (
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
  </>;
  const header = { ...row, alignItems: "center", padding: 8, borderBottomWidth: 1, borderColor: c.border } as const;
  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: c.surface0 }}>
      {!!tid && <View style={{ ...row, alignItems: "center", padding: 8, borderBottomWidth: 1, borderColor: c.border }}>
        {button("← 뒤로", back)}
        {line(taskProject?.title ?? chosenProject?.title ?? "", true)}
      </View>}
      {desktop ? (
        <View style={{ flex: 1, minHeight: 0, flexDirection: "row" }}>
          <View key={entry?.parent_id ?? tid} style={{ flex: 2, minWidth: 0, borderRightWidth: 1, borderColor: c.border }}>
            {parent && <>
              <View style={header}>
                {button(parent.title, () => openCard(parent.id))}
                {batchAvailable && button("나머지 일괄 위임", () => start("batch", parent, parent.revision))}
              </View>
              <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 8 }}>
                {line("상위 목표", true)}
                {[parent.why, parent.what].filter(Boolean).map((goal, index) => <View key={index}>{line(goal)}</View>)}
                {!parent.why && !parent.what && line(parent.instruction || "—")}
                {line("인수조건", true)}{line(parent.acceptance || "—")}
                {parent.children.length > 0 && line("하위 작업", true)}
                {parent.children.filter((ch) => ch.status !== "done").map(childButton)}
                {parent.children.some((ch) => ch.status === "done") &&
                  completedToggle(parent.id, "완료된 하위 카드", parent.children.filter((ch) => ch.status === "done").length)}
                {expandedCompleted.has(parent.id) && parent.children.filter((ch) => ch.status === "done").map(childButton)}
              </ScrollView>
            </>}
          </View>
          <View style={{ flex: 3, minWidth: 0 }}>
            {t && <>
              <View style={header}>
                {line(t.title + " · " + stages[t.status], true)}
                {delegateAvailable && button("개별 위임", () => start("delegate"))}
              </View>
              <ReadingScroll key={tid} page={page} style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 12 }}>
                {body}
              </ReadingScroll>
            </>}
            {!t && line(error || "카드를 불러오는 중…")}
          </View>
        </View>
      ) : (!tid || t) ? (
        <ReadingScroll key={tid || "kanban"} page={page} style={{ flex: 1 }}
          contentContainerStyle={{ gap: 12, padding: layout.compact ? 12 : 22 }}>
          {body}
        </ReadingScroll>
      ) : line(error || "카드를 불러오는 중…")}
    </View>
  );
}
