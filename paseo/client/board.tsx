import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Pressable, Text, View, type PressableProps, type ScrollView as NativeScrollView, type ScrollViewProps } from "react-native";
import {
  copyText,
  ExternalLink,
  ScrollView,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { kanbanPreferences, kanbanSettings } from "../shared/kanban-settings";
import { newRequestId, pressFold, takeRequest } from "../shared/stage-focus";
import { activeBoards } from "../shared/active-board";
import { PoButton } from "./po-button";
import { FlowPanel, FlowSummary, useSessionStates } from "./flow";
import { focusBoardControl, readLegacyBoardPreferences } from "./web";
import { useRpc, useSettings, type PluginScreenProps } from "@getpaseo/plugin/client";
import {
  kanban,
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
type Stage = Card["status"];
const stageOrder = Object.keys(stages) as Stage[];
const cardWidth = 340;
const periods = { "24h": "24시간", "7d": "7일", all: "전체" } as const;
type Period = keyof typeof periods;
const lanePadding = 9;
const laneBorder = 1;
const laneWidth = cardWidth + 2 * (lanePadding + laneBorder);
const laneGap = 10;

const gradeLabel = (grade: Card["grade"]) => "작업 등급 · " + (grade || "미지정");

type Visit = { id: string; x: number; y: number; contextY: number; expandedRun: string; sections?: Record<string, boolean>; cardFocus?: string; focusStage?: Stage };
const visit = (id: string): Visit => ({ id, x: 0, y: 0, contextY: 0, expandedRun: "" });

type BoardReturn = {
  stage: Stage;
  archived: boolean;
  pid: string;
  page: Visit;
  trail: Visit[];
  focus: string;
  focusStage: Stage | null;
  from: string;
};
const boardReturns = new Map<string, BoardReturn>();
// Opening a count press from a board that is already open stacks a second board screen; the first stays mounted underneath
// and is what Back shows again. It adopts the saved return state at once so it shows the same stage view and card position.
const returnListeners = new Set<(hostId: string, state: BoardReturn) => void>();
// A sidebar count press opens one stage over all projects and all time. The request is consumed once per host,
// so reopening the screen with the same params (for example when returning from a chat) keeps the resumed view.
const consumedFocus = new Map<string, Set<string>>();
const closedLaneWidth = 158;
const isFocusStage = (value: string): value is Stage => (stageOrder as string[]).includes(value) && value !== "done";
function takeFocus(hostId: string, params: Record<string, string>) {
  return takeRequest(consumedFocus, hostId, params, isFocusStage);
}
function laneOffset(key: Stage, collapsed: Stage[]) {
  let x = 0;
  for (const stage of stageOrder) {
    if (stage === key) break;
    x += (collapsed.includes(stage) ? closedLaneWidth : laneWidth) + laneGap;
  }
  return x;
}

function ReadingScroll({ page, context = false, ...props }: ScrollViewProps & { page: Visit; context?: boolean }) {
  const scroll = useRef<NativeScrollView>(null);
  const position = context ? "contextY" : "y";
  const measured = useRef(false);
  const [viewport, setViewport] = useState(0);
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    if (!viewport || !height) return;
    const y = Math.min(Math.max(0, page[position]), Math.max(0, height - viewport));
    page[position] = y;
    measured.current = true;
    scroll.current?.scrollTo({ y, animated: false });
  }, [page, position, viewport, height]);
  return (
    <ScrollView {...props} ref={scroll} scrollEventThrottle={16}
      onLayout={({ nativeEvent }) => setViewport(nativeEvent.layout.height)}
      onContentSizeChange={(_, nextHeight) => setHeight(nextHeight)}
      onScroll={({ nativeEvent }) => { if (measured.current) page[position] = nativeEvent.contentOffset.y; }}
    />
  );
}

function KanbanScroll({ page, children }: { page: Visit; children: ReactNode }) {
  const scroll = useRef<NativeScrollView>(null);
  const measuredPage = useRef<Visit>(null);
  const [viewportWidth, setViewportWidth] = useState(0);
  const [contentWidth, setContentWidth] = useState(0);
  useLayoutEffect(() => {
    if (!viewportWidth || !contentWidth) return;
    page.x = Math.min(Math.max(0, page.x), Math.max(0, contentWidth - viewportWidth));
    measuredPage.current = page;
    scroll.current?.scrollTo({ x: page.x, animated: false });
  }, [page, viewportWidth, contentWidth]);
  return (
    <ScrollView ref={scroll} horizontal style={{ width: "100%" }} scrollEventThrottle={16}
      onLayout={({ nativeEvent }) => setViewportWidth(nativeEvent.layout.width)}
      onContentSizeChange={setContentWidth}
      onScroll={({ nativeEvent }) => {
        if (measuredPage.current === page) page.x = nativeEvent.contentOffset.x;
      }}
      contentContainerStyle={{ flexDirection: "row", alignItems: "flex-start", gap: laneGap }}>
      {children}
    </ScrollView>
  );
}

function DetailPressable({ focusColor, restoreFocus, style, ...props }: PressableProps & {
  focusColor?: string;
  restoreFocus?: () => void;
}) {
  const control = useRef<View>(null);
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!restoreFocus) return;
    focusBoardControl(control.current);
    restoreFocus();
  }, [restoreFocus]);
  return (
    <Pressable {...props} ref={control}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={(state) => [
        typeof style === "function" ? style(state) : style,
        focused && !props.disabled && { outlineColor: focusColor, outlineStyle: "solid", outlineWidth: 2, outlineOffset: 2 },
      ]}
    />
  );
}

function activeRun(task: Detail) {
  return task.runs.find((r) => r.mode !== "plan" && ["queued", "working", "review"].includes(r.state));
}

export function Board({ theme, layout, navigation, host, params, openModelSettings }: PluginScreenProps & { openModelSettings: () => void }) {
  return <HostBoard key={host.id} {...{ theme, layout, navigation, host, params, openModelSettings }} />;
}

function HostBoard({ theme, layout, navigation, host, params, openModelSettings }: Pick<PluginScreenProps, "theme" | "layout" | "navigation" | "host" | "params"> & { openModelSettings: () => void }) {
  const call = useRpc(rpc), c = theme.colors;
  const settings = useSettings(kanbanSettings);
  const [legacyPreferences] = useState(() => kanbanPreferences.catch(kanbanPreferences.parse({})).parse(readLegacyBoardPreferences(host.id)));
  const defaults = settings.status === "ready" ? legacyPreferences : kanbanPreferences.parse({});
  const savedHosts = settings.status === "ready" ? settings.values.hosts : {};
  const preferences = savedHosts[host.id] ?? defaults;
  // A stage opened from the sidebar overrides period and folding for this view only; saved settings stay as they are.
  const [request] = useState(() => takeFocus(host.id, params));
  const instance = useRef(newRequestId());
  // The host can leave earlier board screens mounted; only the visible one reads the board.
  const [registration] = useState(() => activeBoards.mount(host.id, params));
  useEffect(() => registration.unmount, [registration]);
  const showing = useSyncExternalStore(activeBoards.subscribe, () => activeBoards.isActive(host.id, registration.id));
  const startFocus = request?.kind === "stage" ? request.stage : null;
  // Returning from a chat keeps the stage view that was open; a title press (home request) does not.
  const [focusStage, setFocusStage] = useState<Stage | null>(() =>
    startFocus ?? (request?.kind === "home" ? null : boardReturns.get(host.id)?.focusStage ?? null));
  const period: Period = focusStage ? "all" : preferences.period;
  const collapsed = focusStage ? preferences.collapsed.filter((value) => value !== focusStage) : preferences.collapsed;
  const expandedCompleted = new Set(preferences.expandedCompleted);
  const savingPreferences = useRef(false);

  async function savePreferences(change: Partial<typeof preferences>) {
    if (savingPreferences.current || (settings.status !== "ready" && settings.status !== "invalid")) return;
    savingPreferences.current = true;
    try {
      await settings.save({ hosts: { ...savedHosts, [host.id]: { ...preferences, ...change } } }, settings.revision);
    } finally {
      savingPreferences.current = false;
    }
  }
  const [visibleRoots, setVisibleRoots] = useState<Set<string>>(new Set());
  const [resumed] = useState(() => boardReturns.get(host.id));
  const resume = startFocus ? undefined : resumed;
  const [loaded, setLoaded] = useState(false);
  const returnFocus = useRef(resume?.focus);
  useEffect(() => { boardReturns.delete(host.id); }, [host.id]);
  const [boardWidth, setBoardWidth] = useState(0);
  const compact = layout.compact || (boardWidth > 0 && boardWidth < 640);
  const boardPadding = compact ? 12 : 22;
  const [stage, setStage] = useState<Stage>(startFocus ?? resume?.stage ?? "todo");
  const [archived, setArchived] = useState(resume?.archived ?? false);
  const [projects, setProjects] = useState<(typeof project._output)[]>([]);
  const [pid, setPid] = useState(resume?.pid ?? ""),
    [cards, setCards] = useState<Card[]>([]);
  const sessionStates = useSessionStates(cards, showing);
  const stateOf = (task: Card) => task.flow?.session ? sessionStates[task.flow.session.chat_url] : undefined;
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
  const [expandedRun, setExpandedRun] = useState(resume?.page.expandedRun ?? "");
  const [cleanup, setCleanup] = useState<{ id: string; trees: typeof cleanupCandidates._output; selected: string[] } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState("");
  const [msg, notice] = useState(""),
    [actionError, setActionError] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [result, setResult] = useState(""),
    [evidence, setEvidence] = useState(""),
    [urls, setUrls] = useState("");
  const [nonce, reload] = useState(0),
    lock = useRef(false),
    waiting = useRef(""),
    generation = useRef(0);
  const [page, setPage] = useState(() => resume?.page ?? (startFocus && !layout.compact
    ? { ...visit(""), x: laneOffset(startFocus, preferences.collapsed.filter((value) => value !== startFocus)) } : visit("")));
  const [sections, setSections] = useState<Record<string, boolean>>(resume?.page.sections ?? {});
  const tid = page.id;
  const [targetLines, setTargetLines] = useState("");
  const [pullRequests, setPullRequests] = useState("");
  useEffect(() => { setTargetLines(""); setPullRequests(""); }, [tid, t?.completion?.decision?.id]);
  const trail = useRef<Visit[]>(resume?.trail ?? []);
  const selected = useRef(""),
    editVersion = useRef(false);
  const reportError = useCallback((reason: unknown) => {
    notice("");
    setActionError(String(reason));
  }, []);
  const openChat = useCallback(
    (agentId: string) => {
      if (!navigation) {
        reportError("이 클라이언트에서 담당 대화를 열 수 없습니다.");
        return;
      }
      navigation.openAgent({ agentId, serverId: host.id, focusHost: true });
    },
    [navigation, host.id, reportError],
  );

  useEffect(() => {
    if (!showing) return;
    let alive = true,
      timer: ReturnType<typeof setTimeout>;
    async function load() {
      const g = ++generation.current;
      try {
        const { projects: ps, cards: items, visible_roots } = kanban.parse(await call({
          op: "board.kanban", args: { status: archived ? "archived" : "active", project_id: pid, period },
        }));
        const p = ps.find((v) => v.id === pid);
        const item = items.find((v) => v.id === tid);
        const readDetail = async (id: string) => detail.parse(await call({ op: "task.show", args: { id } }));
        const [d, parent] = await Promise.all([
          item ? readDetail(item.id) : null,
          item?.parent_id && !compact ? readDetail(item.parent_id) : null,
        ]);
        if (!alive || g !== generation.current) return;
        setLoaded(true);
        setProjects(ps);
        setCards(items);
        setVisibleRoots(new Set(visible_roots));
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
  }, [call, pid, tid, nonce, openChat, archived, compact, period, showing]);

  async function act(fn: () => Promise<void | string>, success = "저장했습니다.") {
    if (lock.current) return;
    lock.current = true;
    setActionError("");
    setBusy(true);
    try {
      const message = await fn();
      notice(message ?? success);
      reload((n) => n + 1);
    } catch (e) {
      reportError(e);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  function openCard(id: string) {
    if (id === tid) return;
    if (!tid || compact) trail.current.push({
      ...page, expandedRun, sections: { ...sections, actions: false },
      cardFocus: tid ? undefined : id,
      focusStage: tid ? undefined : rootStage(id),
    });
    selectPage(visit(id));
  }
  function showStage(next: Stage) {
    setFocusStage(next);
    setArchived(false);
    setPid("");
    setStage(next);
    setProjectForm(null);
    trail.current = [];
    selectPage({ ...visit(""), x: compact ? 0
      : laneOffset(next, preferences.collapsed.filter((value) => value !== next)) });
  }
  const adopt = useRef<(state: BoardReturn) => void>(() => {});
  adopt.current = (state) => {
    setFocusStage(state.focusStage);
    setStage(state.stage);
    setArchived(state.archived);
    setPid(state.pid);
    setExpandedRun(state.page.expandedRun);
    trail.current = [...state.trail];
    returnFocus.current = state.focus;
    selectPage(state.page);
  };
  useEffect(() => {
    const listener = (hostId: string, state: BoardReturn) => {
      if (hostId === host.id && state.from !== instance.current) adopt.current(state);
    };
    returnListeners.add(listener);
    return () => { returnListeners.delete(listener); };
  }, [host.id]);
  const requestsSeen = useRef(0);
  useEffect(() => {
    // The first run is the request the screen opened with, already applied at mount.
    if (requestsSeen.current++ === 0) return;
    const next = takeFocus(host.id, params);
    if (next?.kind === "stage") showStage(next.stage);
    else if (next?.kind === "home") {
      setFocusStage(null);
      trail.current = [];
      selectPage(visit(""));
    }
  }, [params.n, params.home]);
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
    setActionError("");
  }
  function button(
    label: string,
    fn: () => void,
    { key = label, expanded, disabled = busy, tone = "secondary", maxLines }: {
      key?: string;
      expanded?: boolean;
      disabled?: boolean;
      tone?: "secondary" | "primary" | "danger";
      maxLines?: number;
    } = {},
  ) {
    const primary = tone === "primary";
    const danger = tone === "danger";
    const detailColor = primary && !disabled ? c.accentForeground : disabled ? c.foregroundMuted : danger ? c.statusDanger : c.foreground;
    const Control = tid ? DetailPressable : Pressable;
    return (
      <Control
        key={key}
        {...(tid ? { focusColor: c.accent } : {})}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ disabled, expanded }}
        disabled={disabled}
        onPress={fn}
        style={({ pressed }) => ({
          alignSelf: "flex-start",
          paddingVertical: tid ? 8 : 6,
          paddingHorizontal: 10,
          borderWidth: 1,
          borderColor: tid && !disabled ? (primary ? c.accent : danger ? c.statusDanger : c.border) : c.border,
          borderRadius: 6,
          ...(tid ? {
            maxWidth: "100%",
            minHeight: 36,
            justifyContent: "center",
            backgroundColor: primary && !disabled ? c.accent : pressed ? c.surface2 : c.surface0,
            opacity: pressed && primary ? 0.84 : 1,
          } : {}),
        })}
      >
        <Text numberOfLines={maxLines} style={tid ? { color: detailColor, fontSize: 13, lineHeight: 18, fontWeight: primary ? "700" : "500" }
          : { color: c.foreground }}>{label}</Text>
      </Control>
    );
  }
  function disclosure(key: string, label: string, maxLines?: number) {
    return button(label, () => setSections((current) => ({ ...current, [key]: !current[key] })),
      { key, expanded: Boolean(sections[key]), maxLines });
  }
  const line = (v: string, bold = false) => (
    <Text
      selectable
      style={{ color: c.foreground, fontWeight: bold ? "700" : "400",
        ...(tid ? { fontSize: 14, lineHeight: 21, flexShrink: 1 } : {}) }}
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
      <View key={label} style={{ gap: tid ? 6 : 3, minWidth: 0 }}>
        {showLabel && (tid ? <Text style={fieldLabel}>{label}</Text> : line(label))}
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
            minHeight: multi ? (tid ? 68 : 52) : 36,
            ...(tid ? { backgroundColor: c.surface0, fontSize: 14, lineHeight: 20, padding: 9,
              textAlignVertical: multi ? "top" : "center" } : {}),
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
  const detailCard = { ...box, minWidth: 0, backgroundColor: c.surface0, padding: compact ? 12 : 16, gap: 12 } as const;
  const panelSurface = { borderWidth: 1, borderColor: c.border, borderRadius: 8, backgroundColor: c.surface1 };
  const contextPanel = { ...panelSurface, minWidth: 0, padding: 12, gap: 10 };
  const sectionTitle = { color: c.foreground, fontSize: 15, lineHeight: 21, fontWeight: "700" } as const;
  const fieldLabel = { color: c.foregroundMuted, fontSize: 12, lineHeight: 17, fontWeight: "600" } as const;
  function heading(label: string) {
    return <Text accessibilityRole="header" style={sectionTitle}>{label}</Text>;
  }
  function completedToggle(scope: string, label: string, count: number) {
    const expanded = expandedCompleted.has(scope);
    return button(
      label + " " + count + "개 " + (expanded ? "접기" : "펼치기"),
      () => savePreferences({ expandedCompleted: expanded
        ? preferences.expandedCompleted.filter((id) => id !== scope)
        : [...preferences.expandedCompleted, scope] }),
      { key: scope, expanded },
    );
  }
  function deleteControl(
    kind: "프로젝트" | "카드",
    item: { id: string; title: string; parent_id?: string | null },
    remove: () => Promise<void>,
  ) {
    if (confirmDelete !== item.id) {
      return button(kind + " 삭제", () => setConfirmDelete(item.id), { tone: "danger" });
    }
    const scope =
      kind === "프로젝트" ? "프로젝트와 소속 카드" : "카드와 하위 카드";
    return (
      <View style={tid ? { ...detailCard, borderColor: c.statusDanger } : { gap: 6 }}>
        {line("‘" + item.title + "’ " + scope + ", 실행 기록을 삭제할까요?")}
        {item.parent_id &&
          line(
            "진행 중인 상위 실행이 있으면 종료됩니다. 다른 하위 카드의 담당은 유지됩니다.",
          )}
        <View style={row}>
          {button(
            "삭제 확인",
            () => void act(remove, kind + "를 삭제했습니다."),
            { tone: "danger" },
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
      <View key={index} style={{ minWidth: 0, alignSelf: "stretch" }}>
        <ExternalLink href={url} accessibilityLabel={url} onError={reportError}>
          {url}
        </ExternalLink>
      </View>
    ) : (
      <View key={index}>
        {line(url)}
        {button(
          "경로 복사",
          () => void copyText(url).catch(reportError),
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
      const parts = [target.id, mode, targetRevision, last?.id ?? "first"];
      if (mode === "delegate" || mode === "batch") {
        const policy = await call({ op: "board.modelPolicy", args: {} });
        if (policy && typeof policy === "object" && "revision" in policy) parts.push(String(policy.revision));
        for (const child of target.children) parts.push(child.id + "-" + child.revision);
      }
      const request_id = parts.join("/");
      const response = await call({
          op: "run.start",
          args: {
            task_id: target.id,
            mode,
            expected_revision: targetRevision,
            request_id,
          },
        });
      if (response && typeof response === "object" && "pending_choice" in response) {
        return String(response.message);
      }
      const r = run.parse(response);
      if (mode === "plan") {
        waiting.current = r.id;
      }
    });
  }
  const active = t && activeRun(t);
  const frozen = t?.status === "done" || t?.status === "awaiting";
  const completion = t?.completion;
  const decision = completion?.decision;
  const mobileParent = t?.parent_id ? cards.find((item) => item.id === t.parent_id) : undefined;
  function bodyField(key: keyof typeof names) {
    if (!t) return null;
    const folded = t.parent_id && (key === "spec" || key === "decisions");
    const label = folded ? (key === "spec" ? "상세 명세" : "결정 이유") : names[key];
    if (frozen && (key === "title" || key === "links")) return null;
    return <View key={key} style={{ gap: 6 }}>
      {folded && disclosure(key, label)}
      {(!folded || sections[key]) && (frozen
        ? <>{!folded && <Text style={fieldLabel}>{label}</Text>}{line(String(t[key] || "—"))}</>
        : field(label, draft[key], (value) => setDraft((d) => ({ ...d, [key]: value })), key !== "title", !folded))}
    </View>;
  }
  const chosenProject = projects.find((p) => p.id === pid);
  const completedChildren =
    t?.children.filter((child) => child.status === "done") ?? [];
  const childButton = (ch: Card) => (
    <View key={ch.id} style={{ gap: 4 }}>
      <DetailPressable focusColor={c.accent} accessibilityRole="button"
        accessibilityLabel={ch.title + " · " + (ch.status === "done" ? "하위 작업 인수" : stages[ch.status]) + " · " + gradeLabel(ch.grade)}
        accessibilityState={{ selected: ch.id === tid, disabled: busy }} disabled={busy}
        onPress={() => openCard(ch.id)}
        style={({ pressed }) => ({
          ...detailCard, padding: 10, gap: 5,
          backgroundColor: pressed ? c.surface2 : c.surface0,
          borderColor: ch.id === tid ? c.accent : c.border,
        })}>
        <Text numberOfLines={2} style={sectionTitle}>{ch.title}</Text>
        <View style={row}>
          {statusBadge(ch.status, true)}
          <Text style={{ ...metadata, ...pill }}>{gradeLabel(ch.grade)}</Text>
        </View>
      </DetailPressable>
      {poButton(ch, "related")}
    </View>
  );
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
      { key: v.id },
    );
  const taskProjectId = t?.project_id ?? cards.find((item) => item.id === tid)?.project_id;
  const taskProject = projects.find((p) => p.id === taskProjectId);
  const desktop = Boolean(tid) && !compact;
  const entry = cards.find((v) => v.id === tid);
  const parent = parentDetail?.id === (entry?.parent_id ?? tid) ? parentDetail : null;
  const parentRun = parent && activeRun(parent);
  const dependenciesDone = (card: Card) => card.after.every((id) => cards.some((v) => v.id === id && v.status === "done"));
  const executable = (card: Card) => Boolean(card.instruction && card.acceptance);
  const remaining = parent?.children.filter((v) => ["todo", "planning", "ready"].includes(v.status) && !["human", "individual"].includes(v.owner ?? "")) ?? [];
  const batchAvailable = parent && !parent.session_family && !archived && !["done","awaiting"].includes(parent.status) && dependenciesDone(parent)
    && (!parentRun || (parentRun.mode === "manual" && parentRun.state === "working"))
    && remaining.length > 0 && remaining.every(executable);
  const delegateAvailable = t && !t.session_family && !archived && !t.children.length && !frozen && !active
    && t.owner !== "human" && executable(t) && dependenciesDone(t)
    && (!t.parent_id || (parent && dependenciesDone(parent) && (parentRun?.mode !== "batch" || t.owner === "individual")));
  const { lanes, childrenByParent, projectTitles, completedByProject } = useMemo(() => {
    const lanes: Record<Stage, Card[]> = {
      todo: [], planning: [], ready: [], running: [], review: [], awaiting: [], done: [],
    };
    const childrenByParent = new Map<string, Card[]>();
    const completedByProject = new Map<string, Card[]>();
    const visibleProjects = projects.filter((p) => !pid || p.id === pid);
    const projectTitles = new Map(visibleProjects.map((p) => [p.id, p.title]));
    for (const item of cards) {
      if (!projectTitles.has(item.project_id)) continue;
      if (item.parent_id) {
        const siblings = childrenByParent.get(item.parent_id) ?? [];
        siblings.push(item);
        childrenByParent.set(item.parent_id, siblings);
      } else if (visibleRoots.has(item.id)) {
        lanes[item.status].push(item);
        if (item.status === "done") {
          const completed = completedByProject.get(item.project_id) ?? [];
          completed.push(item);
          completedByProject.set(item.project_id, completed);
        }
      }
    }
    return { lanes, childrenByParent, projectTitles, completedByProject };
  }, [cards, projects, pid, visibleRoots]);
  const stageColor: Record<Stage, string> = {
    todo: c.foregroundMuted,
    planning: c.accent,
    ready: c.foregroundMuted,
    running: c.accent,
    review: c.statusWarning,
    awaiting: c.statusWarning,
    done: c.statusSuccess,
  };
  const metadata = { color: c.foregroundMuted, fontSize: 12 };
  const pill = { backgroundColor: c.surface2, paddingHorizontal: 7, paddingVertical: 3, borderRadius: 5 };
  const stageLabel = (key: Stage) => stages[key] + " " + lanes[key].length + "개";
  const statusDot = (key: Stage) => (
    <View accessible={false} style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: stageColor[key] }} />
  );
  function statusBadge(status: Stage, child = false) {
    return (
      <View style={{ ...pill, flexDirection: "row", alignItems: "center", gap: 5 }}>
        {statusDot(status)}
        <Text style={metadata}>{child && status === "done" ? "하위 작업 인수" : stages[status]}</Text>
      </View>
    );
  }
  function rootStage(id: string) {
    const task = cards.find((item) => item.id === id);
    return task?.parent_id ? cards.find((item) => item.id === task.parent_id)?.status : task?.status;
  }
  function poButton(task: Card, placement: "list" | "detail" | "related") {
    if (task.flow && !task.flow.session) return null;
    const focus = placement + ":" + task.id;
    return <PoButton task={task} colors={c} navigation={navigation}
      restoreFocus={() => {
        if (returnFocus.current !== focus) return false;
        returnFocus.current = undefined;
        return true;
      }}
      remember={() => {
        const state = { stage, archived, pid, page: { ...page, expandedRun, sections,
          focusStage: placement === "list" ? rootStage(task.id) : undefined },
          trail: [...trail.current], focus, focusStage, from: instance.current };
        boardReturns.set(host.id, state);
        for (const listener of returnListeners) listener(host.id, state);
        return () => {
          if (boardReturns.get(host.id) === state) boardReturns.delete(host.id);
        };
      }} />;
  }
  function boardCard(task: Card) {
    const children = childrenByParent.get(task.id) ?? [];
    return (
      <View key={task.id} style={{ ...box, width: cardWidth, padding: 0, gap: 0, backgroundColor: c.surface0 }}>
        <DetailPressable
          focusColor={c.accent}
          accessibilityRole="button"
          accessibilityLabel={task.title}
          accessibilityHint="카드 상세 및 실행 이력 열기"
          restoreFocus={restoreCardFocus(task.id)}
          disabled={busy}
          onPress={() => openCard(task.id)}
          style={({ pressed }) => ({ padding: 11, gap: 7, backgroundColor: pressed ? c.surface2 : c.surface0, borderRadius: 8 })}
        >
          {!pid && <Text style={metadata}>{projectTitles.get(task.project_id)}</Text>}
          <Text style={{ color: c.foreground, fontSize: 15, lineHeight: 22, fontWeight: "700" }}>
            {task.title}
          </Text>
          <View style={{ ...row, alignItems: "center" }}>
            {statusBadge(task.status)}
            <Text style={{ ...metadata, ...pill }}>{gradeLabel(task.grade)}</Text>
          </View>
          {children.length > 0 && (
            <Text style={metadata}>{"하위 카드 " + children.filter((child) => child.status === "done").length + "/" + children.length + " 인수"}</Text>
          )}
          <FlowSummary task={task} state={stateOf(task)} colors={c} />
          <Text style={metadata}>카드 상세 열기 ›</Text>
        </DetailPressable>
        <View style={{ paddingHorizontal: 11, paddingBottom: 9 }}>{poButton(task, "list")}</View>
        {children.map((child) => (
          <View key={child.id} style={{ borderTopWidth: 1, borderColor: c.border }}>
            <DetailPressable focusColor={c.accent} accessibilityRole="button" disabled={busy} onPress={() => openCard(child.id)}
              restoreFocus={restoreCardFocus(child.id)}
              style={({ pressed }) => ({
                paddingHorizontal: 11, paddingVertical: 9, gap: 4,
                backgroundColor: pressed ? c.surface2 : c.surface0, borderBottomLeftRadius: 8, borderBottomRightRadius: 8,
              })}>
              <Text style={{ color: c.foreground, fontSize: 13, lineHeight: 19 }}>{child.title}</Text>
              <Text style={metadata}>{(child.status === "done" ? "하위 작업 인수" : stages[child.status]) + " · " + gradeLabel(child.grade)}</Text>
              <FlowSummary task={child} state={stateOf(child)} colors={c} />
            </DetailPressable>
            <View style={{ paddingHorizontal: 11, paddingBottom: 9 }}>{poButton(child, "list")}</View>
          </View>
        ))}
      </View>
    );
  }
  function restoreCardFocus(id: string) {
    if (page.cardFocus === id) return () => { page.cardFocus = undefined; };
  }
  function lane(key: Stage) {
    const group = lanes[key], closed = collapsed.includes(key);
    const target = page.cardFocus ?? (returnFocus.current?.startsWith("list:") ? returnFocus.current.slice(5) : undefined);
    const task = cards.find((item) => item.id === target);
    const root = task?.parent_id ? cards.find((item) => item.id === task.parent_id) : task;
    const reachable = root && visibleRoots.has(root.id) && !collapsed.includes(root.status) &&
      (!compact || stage === root.status) && (root.status !== "done" || expandedCompleted.has(root.project_id));
    const fallback = loaded && target && !reachable &&
      key === (compact ? stage : page.focusStage ?? root?.status);
    return (
      <View key={key} style={{ ...box, width: closed ? 158 : laneWidth, flexShrink: 0, padding: lanePadding,
        borderWidth: laneBorder, gap: 8, backgroundColor: c.surface1 }}>
        <DetailPressable focusColor={c.accent} accessibilityRole="button"
          accessibilityLabel={stageLabel(key) + (closed ? " 펼치기" : " 접기")}
          accessibilityState={{ expanded: !closed }} aria-expanded={!closed}
          restoreFocus={fallback ? () => { page.cardFocus = undefined; returnFocus.current = undefined; } : undefined}
          onPress={() => {
            const next = pressFold(preferences.collapsed, key, focusStage);
            setFocusStage(next.focus);
            if (next.saved) void savePreferences({ collapsed: next.saved });
          }}
          style={{ flexDirection: "row", alignItems: "center", gap: 7, paddingHorizontal: 3, minHeight: 28 }}>
          <Text style={{ color: c.foreground, fontWeight: "700", flex: 1 }}>{stages[key]}</Text>
          <Text style={{ ...metadata, ...pill, fontVariant: ["tabular-nums"] }}>{group.length}</Text>
          <Text style={metadata}>{closed ? "＋" : "−"}</Text>
        </DetailPressable>
        {!closed && <>
        {!group.length && <Text style={{ ...metadata, padding: 8 }}>카드 없음</Text>}
        {key === "done" ? Array.from(completedByProject, ([projectId, completed]) => (
          <View key={projectId} style={{ gap: 8 }}>
            {completedToggle(projectId, pid ? "완료 카드" : projectTitles.get(projectId) + " 완료 카드", completed.length)}
            {expandedCompleted.has(projectId) && completed.map(boardCard)}
          </View>
        )) : group.map(boardCard)}
        </>}
      </View>
    );
  }
  const body = <>
      {!tid && <>
      {line(chosenProject?.title ?? "전체 프로젝트", true)}
      <View style={row}>
        {button("전역 모델 설정", openModelSettings)}
        {button("전체 프로젝트", () => { setPid(""); choose(""); })}
        {projects.map((p) =>
          button(
            p.title,
            () => {
              setPid(p.id);
              choose("");
            },
            { key: p.id },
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
      {!tid && Boolean(error || actionError || msg) && line(error || actionError || msg)}
      {t && (
        <View style={detailCard}>
          <View style={{ ...row, alignItems: "center" }}>
            {statusBadge(t.status, Boolean(t.parent_id))}
            <Text style={{ ...metadata, ...pill }}>{gradeLabel(t.grade)}</Text>
            <Text style={metadata}>
              {"본문 v" + revision + (revision === t.revision ? "" : " · 새 판본 v" + t.revision)}
            </Text>
          </View>
          <View style={{ ...row, alignItems: "center", justifyContent: "space-between" }}>
            <Text accessibilityRole="header" selectable
              style={{ color: c.foreground, flexShrink: 1, fontSize: compact ? 22 : 24,
                lineHeight: compact ? 30 : 32, fontWeight: "700" }}>
              {t.title}
            </Text>
            {poButton(t, "detail")}
          </View>
          <View style={{ ...row, alignItems: "center" }}>
            <Text selectable style={{ ...metadata, flexShrink: 1 }}>{"카드 ID · " + t.id}</Text>
            {button("ID 복사", () => void copyText(t.id)
              .then(() => {
                setActionError("");
                notice("카드 ID를 복사했습니다.");
              })
              .catch(reportError))}
            {desktop && delegateAvailable && button("개별 위임", () => start("delegate"))}
          </View>
        </View>
      )}
      {mobileParent && compact && <View style={contextPanel}>
        {heading("상위 카드")}
        {disclosure("parent", mobileParent.title, 2)}
        {sections.parent && <View style={detailCard}>
          {heading("목표")}
          {line(mobileParent.what || mobileParent.instruction || "미입력")}
          {!!mobileParent.why && line(mobileParent.why)}
          {line("인수조건", true)}
          {line(mobileParent.acceptance || "미입력")}
          {button("상위 카드 열기", () => openCard(mobileParent.id))}
        </View>}
      </View>}
      {projects.length > 0 &&
        (!tid || (t && !t.parent_id && !frozen && !active)) &&
        button(tid ? "하위 카드로 분할" : "카드 만들기", () => {
          setNewProject(t?.project_id ?? pid);
          setNewCard((v) => !v);
          setNewTitle("");
        })}
      {newCard && (
        <View style={tid ? detailCard : box}>
          {line("소속 프로젝트 · " + (projects.find((p) => p.id === newProject)?.title ?? "선택하세요"))}
          {!tid && <View style={row}>
            {projects.map((p) => button((newProject === p.id ? "✓ " : "") + p.title, () => setNewProject(p.id), { key: p.id }))}
          </View>}
          {field("새 카드 제목", newTitle, setNewTitle)}
          {button("카드 추가", createCard, {
            key: "create", disabled: busy || !newTitle.trim() || !projects.some((p) => p.id === newProject),
          })}
        </View>
      )}
      {(settings.saveError || settings.status === "error") && line("보드 설정을 저장하거나 불러오지 못했습니다. 다시 시도하세요.")}
      {settings.status === "error" && button("보드 설정 다시 읽기", () => settings.reload())}
      {!tid && boardWidth > 0 && settings.status !== "loading" && <>
        <View accessibilityLabel="조회 기간" style={row}>
          {(Object.keys(periods) as Period[]).map((value) => (
            <DetailPressable key={value} focusColor={c.accent} accessibilityRole="button"
              aria-pressed={period === value} accessibilityState={{ selected: period === value }}
              onPress={() => { setFocusStage(null); void savePreferences({ period: value }); }}
              style={{ ...pill, padding: 8, borderWidth: 1, borderColor: period === value ? c.accent : c.border,
                backgroundColor: period === value ? c.accent : c.surface0 }}>
              <Text style={{ color: period === value ? c.accentForeground : c.foreground }}>{periods[value]}</Text>
            </DetailPressable>
          ))}
        </View>
        {compact && (
          <View accessibilityLabel="카드 상태" style={{ ...row, alignItems: "stretch" }}>
            {stageOrder.map((key) => {
              const selected = stage === key;
              return (
                <DetailPressable key={key} focusColor={c.accent} accessibilityRole="button" accessibilityLabel={stageLabel(key)}
                  accessibilityState={{ selected }} aria-pressed={selected} onPress={() => {
                    if (selected) return;
                    page.x = 0;
                    setStage(key);
                  }}
                  style={{ ...pill, flexGrow: 1, flexBasis: 94, minHeight: 40, justifyContent: "center",
                    alignItems: "center", borderWidth: 1, borderColor: selected ? c.accent : c.border,
                    backgroundColor: selected ? c.accent : c.surface0 }}>
                  <Text style={{ color: selected ? c.accentForeground : c.foreground, fontWeight: selected ? "700" : "500" }}>
                    {stages[key] + " " + lanes[key].length}
                  </Text>
                </DetailPressable>
              );
            })}
          </View>
        )}
        <KanbanScroll key={compact ? stage : "wide"} page={page}>
          {compact ? lane(stage) : stageOrder.map(lane)}
        </KanbanScroll>
      </>}
      {t && (
        <View style={{ gap: 12 }}>
          {t.flow && <FlowPanel key={t.id} task={t} state={stateOf(t)} colors={c} section={detailCard}
            heading={heading} line={line} button={button} field={field} act={act}
            call={(op, args) => call({ op, args })} />}
          {!t.flow && t.session_family && !frozen && t.children.length > 0 && <View style={detailCard}>
            {heading("진행 상황")}
            {t.children.every((child) => child.status === "done") ? <>
              {line("하위 카드를 모두 완료했습니다. 전체 결과를 확인한 뒤 완료하세요.")}
              {button("완료", () => void act(async () => { await call({ op: "task.finish", args: { id: t.id } }); }, "완료했습니다."), { tone: "primary" })}
            </> : line("메인 세션이 하위 카드를 맡고 있습니다. 하위 카드를 모두 완료하면 이 카드를 완료할 수 있습니다.")}
          </View>}
          <View style={detailCard}>
            {heading(frozen ? "저장된 본문" : "본문 편집")}
            {(Object.keys(names) as (keyof typeof names)[]).map(bodyField)}
            {!frozen && (
              <View accessibilityRole="radiogroup" accessibilityLabel="작업 등급" style={{ gap: 6 }}>
                <Text style={fieldLabel}>작업 등급 선택</Text>
                <View style={row}>
                  {grades.map((grade) => {
                    const checked = draft.grade === grade;
                    return (
                      <DetailPressable key={grade} focusColor={c.accent} accessibilityRole="radio" accessibilityLabel={grade || "미지정"}
                        aria-checked={checked}
                        accessibilityState={{ checked, disabled: busy }} disabled={busy}
                        onPress={() => setDraft((current) => ({ ...current, grade }))}
                        style={({ pressed }) => ({
                          minHeight: 36, justifyContent: "center", paddingVertical: 6, paddingHorizontal: 10,
                          borderWidth: 1, borderColor: checked ? c.accent : c.border, borderRadius: 6,
                          backgroundColor: checked || pressed ? c.surface2 : c.surface0,
                        })}>
                        {line((checked ? "✓ " : "") + (grade || "미지정"), checked)}
                      </DetailPressable>
                    );
                  })}
                </View>
              </View>
            )}
            {!frozen && (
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
                  { tone: "primary" },
                )}
                {button("저장된 본문 다시 읽기", () => {
                  setActionError("");
                  notice("");
                  editVersion.current = true;
                  reload((n) => n + 1);
                })}
              </View>
            )}
          </View>
          {completion && frozen && <View style={detailCard}>
            {heading(t.status === "done" ? "완료 근거" : "사용자 판단 대기")}
            {!decision && t.completion_kind !== "result" && <>
              {field("개발 반영 대상 (한 줄에 저장소 | 출발 브랜치 | 검수 커밋 | 대상 브랜치)", targetLines, setTargetLines, true)}
              {button("병합 방식 요청", () => void act(async () => {
                await call({ op: "run.requestCompletion", args: { id: completion.run_id, kind: "development", target_lines: targetLines } });
              }))}
            </>}
            {!decision && t.completion_kind !== "development" && button("비개발 결과 확인 요청", () => void act(async () => {
              await call({ op: "run.requestCompletion", args: { id: completion.run_id, kind: "result" } });
            }))}
            {decision && line(decision.context.review_summary ?? decision.impact)}
            {decision && line(decision.answer ? "사용자 결정 · " + decision.answer : "내 결정에서 응답하세요.")}
            {decision?.answer === "보류" && button("판단 재개", () => void act(async () => {
              await call({ op: "decision.resume", args: { id: decision.id } });
            }))}
            {decision && !completion.completed_at && ["직접 병합", "PR 생성"].includes(decision.answer ?? "") && <>
              {decision.answer === "PR 생성" && field("대상 순서대로 PR URL (한 줄에 하나)", pullRequests, setPullRequests, true)}
              {button("대상 반영 확인", () => void act(async () => {
                await call({ op: "run.verifyCompletion", args: { id: decision.id,
                  pr_urls: decision.answer === "PR 생성" ? (pullRequests.trim() ? split(pullRequests) : completion.pr_urls ?? []) : [] } });
              }), { tone: "primary" })}
            </>}
            {completion.error && line(completion.error)}
            {completion.completed_at && line(JSON.stringify(completion.proof, null, 2))}
          </View>}
          {t.cleanup_resources.length > 0 && <View style={detailCard}>
            {heading("완료 후 정리")}
            {t.cleanup_resources.map((item) => <View key={item.id} style={{ gap: 4 }}>
              {line((item.kind === "session" ? "세션 · " : "워크트리 · ") +
                ({ waiting: "대기", success: "성공", preserved: "보존", failed: "실패" }[item.state]))}
              {line(item.resource)}
              {item.reason && line(item.reason)}
              {item.state === "failed" && button("정리 재시도", () => void act(async () => {
                await call({ op: "task.cleanupRetry", args: { id: t.id, resource_id: item.id } });
              }))}
            </View>)}
          </View>}
          {t.can_cleanup && (cleanup?.id !== t.id
            ? button("세션·워크트리 정리", () => void act(async () => {
                const trees = cleanupCandidates.parse(await call({ op: "task.cleanupPreview", args: { id: t.id } }));
                setCleanup({ id: t.id, trees, selected: [] });
              }, ""))
            : <View style={detailCard}>
                {heading("세션 보관 및 워크트리 정리")}
                {!cleanup.trees.length && line("결과 파일에서 찾은 워크트리가 없습니다.")}
                {cleanup.trees.map((tree) => {
                  const checked = cleanup.selected.includes(tree.path);
                  return <View key={tree.path}>
                    <DetailPressable focusColor={c.accent} accessibilityRole="checkbox" accessibilityState={{ checked }} disabled={busy}
                      onPress={() => setCleanup({ ...cleanup, selected: checked
                        ? cleanup.selected.filter((path) => path !== tree.path) : [...cleanup.selected, tree.path] })}>
                      {line((checked ? "☑ " : "☐ ") + tree.path)}
                    </DetailPressable>
                    {line("함께 참조한 카드 · " + (tree.shared.map((card) => card.title + " (" + card.id + ")").join(", ") || "없음"))}
                  </View>;
                })}
                {button(cleanup.selected.length ? "세션 보관 및 선택한 워크트리 정리" : "세션만 보관", () => void act(async () => {
                  try {
                    await call({ op: "task.cleanup", args: { id: t.id, worktrees: cleanup.selected } });
                  } finally {
                    setCleanup(null);
                  }
                }, "정리를 마쳤습니다."), { tone: "danger" })}
                {button("취소", () => setCleanup(null))}
              </View>)}
          {!archived && !frozen && !active && !t.session_family && (
            <View style={detailCard}>
              {heading("작업 상태와 실행")}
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
            </View>
          )}
          {!desktop && !archived && active?.mode === "manual" &&
            active.state === "working" &&
            t.children.length > 0 &&
            button("나머지 일괄 위임", () => start("batch"))}
          {!desktop && t.children.length > 0 && <View style={contextPanel}>
            {heading("하위 카드")}
            {t.children.filter((ch) => ch.status !== "done").map(childButton)}
            {completedChildren.length > 0 && completedToggle(t.id, "인수된 하위 카드", completedChildren.length)}
            {expandedCompleted.has(t.id) && completedChildren.map(childButton)}
          </View>}
          {!active && !frozen && (
            <View style={detailCard}>
              {heading("선행 카드")}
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
            t.children.every((child) => child.status === "done") && (
              <View style={detailCard}>
                {heading("실행 결과")}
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
                  { tone: "primary" },
                )}
              </View>
            )}
          {active?.state === "review" && !active.batch_id && (
            <View style={detailCard}>
              {heading("실행 검토")}
              {line(active.result || "")}
              {line(active.evidence || "")}
              {field("검증 근거 또는 반려 사유", evidence, setEvidence, true)}
              <View style={row}>
                {["accept", "reject"].map((d) =>
                  button(
                    d === "accept" ? (t.parent_id ? "하위 작업 인수" : "전체 검수 수락") : "반려",
                    () =>
                      void act(async () => {
                        await call({
                          op: "run.review",
                          args: { id: active.id, decision: d, note: evidence },
                        });
                      }),
                    { tone: d === "accept" ? "primary" : "danger" },
                  ),
                )}
              </View>
            </View>
          )}
          {desktop && !t.parent_id && !frozen && (t.spec || t.decisions) && <View style={detailCard}>
            {heading(names.spec)}{line(t.spec || "—")}
            {heading(names.decisions)}{line(t.decisions || "—")}
          </View>}
          {t.links.length > 0 && <View style={detailCard}>
            {heading("저장된 자료·파일")}
            {t.links.map(resource)}
          </View>}
          {t.waiting_for_model && line("반려 후 새 배정의 모델 선택을 기다립니다. 담당 PO가 없으면 이 카드에 기획을 배정하세요.")}
          {!t.parent_id && t.runs.length > 0 && heading("실행 이력")}
          {t.parent_id && disclosure("history", "지난 실행 이력")}
          {t.parent_id && sections.history && !t.runs.some((r) => r.id !== active?.id) && line("지난 실행이 없습니다.")}
          {t.runs.filter((r) => !t.parent_id || r.id === active?.id || sections.history).map((r) => (
            <View key={r.id} style={detailCard}>
              <View style={{ ...row, alignItems: "center" }}>
                {heading(runMode[r.mode] + " · v" + r.snapshot.task.revision)}
                <View style={{ ...pill, flexDirection: "row", alignItems: "center", gap: 5 }}>
                  <View accessible={false} style={{ width: 7, height: 7, borderRadius: 4,
                    backgroundColor: r.state === "accepted" ? c.statusSuccess
                      : r.state === "rejected" ? c.statusDanger
                      : r.state === "review" ? c.statusWarning
                      : r.state === "working" ? c.accent : c.foregroundMuted,
                  }} />
                  <Text style={metadata}>{runState[r.state]}</Text>
                </View>
              </View>
              <Text selectable style={metadata}>{r.id}</Text>
              {!r.deliveries.length && line("모델 선택 기록 없음")}
              {r.deliveries.map(job => {
                const selected = job.model_selection ?? (job.kind === "verify" ? r.snapshot.review_selection : r.snapshot.model_selection);
                const proof = job.model_evidence;
                if (job.kind === "reconnect") return null;
                return <View key={job.id} style={{ gap: 4 }}>
                  {job.previous_attempts?.map(attempt => <View key={attempt.message_id}>{line("이전 배정 · " + attempt.selection.selected + " · " + attempt.selection.selector + " · " + attempt.selection.reason + " · " + attempt.error)}</View>)}
                  {line(selected ? selected.cell + " · 기본 " + selected.default + " · 선택 " + selected.selected : "모델 선택 기록 없음")}
                  {selected && line(selected.selector + " · " + selected.reason + " · 카드 v" + selected.task_revision + " / 설정 v" + selected.policy_revision)}
                  {line(proof ? "요청 " + proof.requested + " · " + (proof.level === "turn" ? "실제 턴" : "세션 설정") + " " +
                    (proof.confirmed ?? "미확인") + " · " + proof.observed_at + " · " + proof.agent_id + (proof.turn_id ? " · 턴 " + proof.turn_id : "") + " · 메시지 " + proof.message_id : "호스트 확인 기록 없음")}
                  {job.phase === "blocked" && line("설정을 수정한 뒤 담당 배정자가 run.replaceModel로 새 선택과 이유를 지정하세요.")}
                </View>;
              })}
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
                <View style={{ ...box, minWidth: 0, backgroundColor: c.surface1 }}>
                  {line(JSON.stringify(r.snapshot, null, 2))}
                </View>}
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
  const feedbackError = error || actionError;
  const feedback = busy ? "처리 중…" : feedbackError || msg;
  return (
    <View onLayout={({ nativeEvent }) => setBoardWidth(nativeEvent.layout.width)}
      style={{ flex: 1, minHeight: 0, backgroundColor: c.surface0 }}>
      {!!tid && <View style={{ paddingHorizontal: boardPadding, paddingVertical: 8, gap: 6,
        borderBottomWidth: 1, borderColor: c.border, backgroundColor: c.surface0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          {button("← 뒤로", back)}
          <Text numberOfLines={1} style={{ ...fieldLabel, flex: 1 }}>{taskProject?.title ?? chosenProject?.title ?? ""}</Text>
        </View>
        {!!feedback && <View style={{ ...box, padding: 8, backgroundColor: c.surface1,
          borderColor: feedbackError && !busy ? c.statusDanger : c.border }}>
          <Text accessibilityRole={feedbackError && !busy ? "alert" : "text"} accessibilityLiveRegion="polite"
            style={{ ...fieldLabel, color: feedbackError && !busy ? c.statusDanger : c.foreground }}>
            {(feedbackError && !busy ? "오류 · " : "") + feedback}
          </Text>
        </View>}
      </View>}
      {desktop ? (
        <View style={{ flex: 1, minHeight: 0, flexDirection: "row", gap: 10, paddingHorizontal: boardPadding, paddingVertical: 12 }}>
          <View key={entry?.parent_id ?? tid} style={{ ...panelSurface, flex: 2, minWidth: 0 }}>
            {parent && (
              <ReadingScroll key={tid} page={page} context style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 10 }}>
                <View style={detailCard}>
                  {heading("상위 카드")}
                  {button(parent.title, () => openCard(parent.id), { maxLines: 2 })}
                  {batchAvailable && button("나머지 일괄 위임", () => start("batch", parent, parent.revision))}
                  {heading("상위 목표")}
                  {[parent.why, parent.what].filter(Boolean).map((goal, index) => <View key={index}>{line(goal)}</View>)}
                  {!parent.why && !parent.what && line(parent.instruction || "—")}
                  {heading("인수조건")}{line(parent.acceptance || "—")}
                </View>
                {parent.children.length > 0 && heading("하위 작업")}
                {parent.children.filter((ch) => ch.status !== "done").map(childButton)}
                {parent.children.some((ch) => ch.status === "done") &&
                  completedToggle(parent.id, "인수된 하위 카드", parent.children.filter((ch) => ch.status === "done").length)}
                {expandedCompleted.has(parent.id) && parent.children.filter((ch) => ch.status === "done").map(childButton)}
              </ReadingScroll>
            )}
          </View>
          <View style={{ ...panelSurface, flex: 3, minWidth: 0 }}>
            {t ? (
              <ReadingScroll key={tid} page={page} style={{ flex: 1 }}
                contentContainerStyle={{ gap: 12, padding: 12 }}>
                {body}
              </ReadingScroll>
            ) : !error && line("카드를 불러오는 중…")}
          </View>
        </View>
      ) : ((!tid && (!resume || (loaded && settings.status !== "loading" && boardWidth > 0))) || t) ? (
        <ReadingScroll key={tid || "kanban"} page={page} style={{ flex: 1, ...(tid ? { backgroundColor: c.surface1 } : {}) }}
          contentContainerStyle={{ gap: 12, padding: boardPadding }}>
          {body}
        </ReadingScroll>
      ) : !error && line("카드를 불러오는 중…")}
    </View>
  );
}
