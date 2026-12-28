import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { useRpc, useSettings, type PluginScreenProps } from "@getpaseo/plugin/client";
import { activeBoards } from "../shared/active-board";
import { detail, kanban, project, rpc, type Card, type Detail, type KanbanCard } from "../shared/board";
import { questionScreen } from "../shared/chat-cards";
import type { Inbox } from "../shared/decision-inbox";
import { kanbanPreferences, kanbanSettings } from "../shared/kanban-settings";
import { cardRequest, newRequestId, takeRequest } from "../shared/stage-focus";
import { CardDetailView, ParentContextPanel } from "./board-detail";
import { KanbanView, NewCardForm, ProjectBar } from "./board-kanban";
import {
  BoardButton,
  BoardLine,
  createBoardStyles,
  laneOffset,
  ReadingScroll,
  stageOrder,
  visit,
  type BoardReturn,
  type Period,
  type Stage,
  type Visit,
} from "./board-shared";
import { useSessionStates } from "./flow";
import { Text } from "./font-size";
import { FontSizeControl } from "./font-size-control";
import { SessionButton } from "./session-button";
import { readLegacyBoardPreferences } from "./web";

const boardReturns = new Map<string, BoardReturn>();
// Opening a count press from a board that is already open stacks a second board screen; the first stays mounted underneath
// and is what Back shows again. It adopts the saved return state at once so it shows the same stage view and card position.
const returnListeners = new Set<(hostId: string, state: BoardReturn) => void>();
// A sidebar count press opens one stage over all projects and all time. The request is consumed once per host,
// so reopening the screen with the same params (for example when returning from a chat) keeps the resumed view.
const consumedFocus = new Map<string, Set<string>>();
const isFocusStage = (value: string): value is Stage => (stageOrder as string[]).includes(value) && value !== "done";
function takeFocus(hostId: string, params: Record<string, string>) {
  return takeRequest(consumedFocus, hostId, params, isFocusStage);
}

export function Board({
  theme,
  layout,
  navigation,
  host,
  params,
  openScreen,
  openModelSettings,
  inbox,
}: PluginScreenProps & { openModelSettings: () => void; inbox: Inbox }) {
  return <HostBoard key={host.id} {...{ theme, layout, navigation, host, params, openScreen, openModelSettings, inbox }} />;
}

function HostBoard({
  theme,
  layout,
  navigation,
  host,
  params,
  openScreen,
  openModelSettings,
  inbox,
}: Pick<PluginScreenProps, "theme" | "layout" | "navigation" | "host" | "params" | "openScreen"> & {
  openModelSettings: () => void;
  inbox: Inbox;
}) {
  const call = useRpc(rpc);
  const c = theme.colors;
  const { questions, questionError } = useSyncExternalStore(inbox.subscribe, inbox.snapshot);
  const settings = useSettings(kanbanSettings);
  const [legacyPreferences] = useState(() => kanbanPreferences.catch(kanbanPreferences.parse({})).parse(readLegacyBoardPreferences(host.id)));
  const defaults = settings.status === "ready" ? legacyPreferences : kanbanPreferences.parse({});
  const savedHosts = settings.status === "ready" ? settings.values.hosts : {};
  const preferences = savedHosts[host.id] ?? defaults;
  // A stage opened from the sidebar overrides period and folding for this view only; saved settings stay as they are.
  // A card's address keeps meaning that card after a reload, unless a saved return state says where the user was.
  const [request] = useState(() => takeFocus(host.id, params) ?? (boardReturns.has(host.id) ? null : cardRequest(params)));
  const startCard = request?.kind === "card" ? request : null;
  const instance = useRef(newRequestId());
  // The host can leave earlier board screens mounted; only the visible one reads the board.
  const [registration] = useState(() => activeBoards.mount(host.id, params));
  useEffect(() => registration.unmount, [registration]);
  const showing = useSyncExternalStore(activeBoards.subscribe, () => activeBoards.isActive(host.id, registration.id));
  const startFocus = request?.kind === "stage" ? request.stage : null;
  // Returning from a chat keeps the stage view that was open; a title press (home request) does not.
  const [focusStage, setFocusStage] = useState<Stage | null>(() =>
    startFocus ?? (request?.kind === "home" || startCard ? null : boardReturns.get(host.id)?.focusStage ?? null));
  const period: Period = focusStage ? "all" : preferences.period;
  const collapsed = focusStage ? preferences.collapsed.filter((value) => value !== focusStage) : preferences.collapsed;
  const expandedCompleted = useMemo(() => new Set(preferences.expandedCompleted), [preferences.expandedCompleted]);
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
  const resume = startFocus || (startCard && resumed?.page.id !== startCard.card) ? undefined : resumed;
  const [loaded, setLoaded] = useState(false);
  const loadedScope = useRef("");
  const returnFocus = useRef(resume?.focus);
  useEffect(() => { boardReturns.delete(host.id); }, [host.id]);
  const [boardWidth, setBoardWidth] = useState(0);
  const compact = layout.compact || (boardWidth > 0 && boardWidth < 640);
  const boardPadding = compact ? 12 : 22;
  const styles = useMemo(() => createBoardStyles(c, compact), [c, compact]);

  const [stage, setStage] = useState<Stage>(startFocus ?? resume?.stage ?? "todo");
  const [archived, setArchived] = useState(resume?.archived ?? startCard?.archived ?? false);
  const [projects, setProjects] = useState<(typeof project._output)[]>([]);
  const [pid, setPid] = useState(resume?.pid ?? "");
  const [cards, setCards] = useState<KanbanCard[]>([]);
  const [t, setTask] = useState<Detail | null>(null);
  const [parentDetail, setParentDetail] = useState<Detail | null>(null);

  const [msg, notice] = useState("");
  const [actionError, setActionError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [nonce, reload] = useState(0);
  const lock = useRef(false);
  const kanbanGeneration = useRef(0);
  const detailGeneration = useRef(0);

  const [page, setPage] = useState(() =>
    resume?.page ?? (startCard ? visit(startCard.card) : startFocus && !layout.compact
      ? { ...visit(""), x: laneOffset(startFocus, preferences.collapsed.filter((value) => value !== focusStage)) } : visit("")));
  const [sections, setSections] = useState<Record<string, boolean>>(resume?.page.sections ?? {});
  const tid = page.id;
  const requestedCard = useRef(startCard?.card);
  const trail = useRef<Visit[]>(resume?.trail ?? []);

  const sessionSourceCards = useMemo(() => (tid && t ? [t, ...t.children] : cards), [tid, t, cards]);
  const sessionStates = useSessionStates(sessionSourceCards, showing);

  const reportError = useCallback((reason: unknown) => {
    notice("");
    setActionError(String(reason));
  }, []);

  const choose = useCallback((id: string) => {
    trail.current = [];
    setSections({});
    setPage(visit(id));
    kanbanGeneration.current++;
    detailGeneration.current++;
    setTask(null);
    notice("");
    setActionError("");
  }, []);

  function selectPage(next: Visit) {
    const id = next.id;
    setSections(next.sections ?? {});
    setPage(next);
    kanbanGeneration.current++;
    detailGeneration.current++;
    if (id === tid) reload((n) => n + 1);
    setTask(null);
    notice("");
    setActionError("");
  }

  // Kanban polling: active every 4s on the board view, or once when deep-linked directly to a card.
  const scopeKey = `${archived ? "archived" : "active"}:${pid}:${period}`;
  useEffect(() => {
    if (!showing || (tid && loadedScope.current === scopeKey)) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function loadKanban() {
      const g = ++kanbanGeneration.current;
      try {
        const { projects: ps, cards: items, visible_roots } = kanban.parse(await call({
          op: "board.kanban",
          args: { status: archived ? "archived" : "active", project_id: pid, period, view: "summary" },
        }));
        if (!alive || g !== kanbanGeneration.current) return;
        setLoaded(true);
        loadedScope.current = scopeKey;
        setProjects(ps);
        setCards(items);
        setVisibleRoots(new Set(visible_roots));
        if (!tid) setError("");
        const p = ps.find((v) => v.id === pid);
        if ((p?.id ?? "") !== pid) {
          setPid(p?.id ?? "");
          if (!tid) choose("");
        }
      } catch (e) {
        if (alive && !tid) setError(String(e));
      } finally {
        if (alive && !tid) timer = setTimeout(loadKanban, 4000);
      }
    }
    void loadKanban();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [call, pid, tid, nonce, archived, period, showing, scopeKey, choose]);

  // Detail polling: runs immediately for the selected card without waiting for board.kanban.
  const knownParentIdRef = useRef<string | null>(null);
  knownParentIdRef.current = cards.find((v) => v.id === tid)?.parent_id ?? null;
  useEffect(() => {
    if (!showing || !tid) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function loadDetail() {
      const g = ++detailGeneration.current;
      try {
        const readDetail = async (id: string) => detail.parse(await call({ op: "task.show", args: { id } }));
        const knownParentId = knownParentIdRef.current;
        const [d, knownParent] = await Promise.all([
          readDetail(tid),
          knownParentId ? readDetail(knownParentId).catch(() => null) : null,
        ]);
        const parent = knownParent ?? (d.parent_id ? await readDetail(d.parent_id).catch(() => null) : null);
        if (!alive || g !== detailGeneration.current) return;
        setTask(d);
        setParentDetail(parent ?? d);
        setError("");
        requestedCard.current = undefined;
      } catch (e) {
        if (!alive || g !== detailGeneration.current) return;
        const message = String(e);
        if (message.includes("카드를 찾을 수 없습니다")) {
          const wasRequested = requestedCard.current === tid;
          choose("");
          if (wasRequested) setActionError("카드를 찾을 수 없습니다. 삭제됐거나 프로젝트의 보관 상태가 바뀌었습니다.");
          return;
        }
        setError(message);
      } finally {
        if (alive) timer = setTimeout(loadDetail, 4000);
      }
    }
    void loadDetail();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [call, tid, nonce, showing, choose]);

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

  function rootStage(id: string) {
    const task = cards.find((item) => item.id === id);
    return task?.parent_id ? cards.find((item) => item.id === task.parent_id)?.status : task?.status;
  }

  function openCard(id: string) {
    if (id === tid) return;
    if (!tid || compact) {
      trail.current.push({
        ...page,
        sections: { ...sections, actions: false },
        cardFocus: tid ? undefined : id,
        focusStage: tid ? undefined : rootStage(id),
      });
    }
    selectPage(visit(id));
  }

  function showStage(next: Stage) {
    setFocusStage(next);
    setArchived(false);
    setPid("");
    setStage(next);
    trail.current = [];
    selectPage({
      ...visit(""),
      x: compact ? 0 : laneOffset(next, preferences.collapsed.filter((value) => value !== next)),
    });
  }

  const adopt = useRef<(state: BoardReturn) => void>(() => {});
  adopt.current = (state) => {
    setFocusStage(state.focusStage);
    setStage(state.stage);
    setArchived(state.archived);
    setPid(state.pid);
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
    } else if (next?.kind === "card") {
      requestedCard.current = next.card;
      setFocusStage(null);
      setArchived(next.archived);
      setPid("");
      choose(next.card);
    }
  }, [params.n, params.home]);

  function remember(focus: string, listStage?: Stage) {
    const state = {
      stage,
      archived,
      pid,
      page: { ...page, sections, focusStage: listStage },
      trail: [...trail.current],
      focus,
      focusStage,
      from: instance.current,
    };
    boardReturns.set(host.id, state);
    for (const listener of returnListeners) listener(host.id, state);
    return () => {
      if (boardReturns.get(host.id) === state) boardReturns.delete(host.id);
    };
  }

  const openQuestion = typeof openScreen === "function" ? (id: string) => {
    const cancelReturn = remember("question:" + id);
    try {
      openScreen(questionScreen(id));
    } catch (reason) {
      cancelReturn();
      reportError(reason);
    }
  } : undefined;

  const toggleSection = useCallback((key: string) => {
    setSections((current) => ({ ...current, [key]: !current[key] }));
  }, []);

  const toggleCompleted = useCallback((scope: string) => {
    const expanded = expandedCompleted.has(scope);
    void savePreferences({
      expandedCompleted: expanded
        ? preferences.expandedCompleted.filter((id) => id !== scope)
        : [...preferences.expandedCompleted, scope],
    });
  }, [expandedCompleted, preferences.expandedCompleted]);

  const chosenProject = projects.find((p) => p.id === pid);
  const taskProjectId = t?.project_id ?? cards.find((item) => item.id === tid)?.project_id;
  const taskProject = projects.find((p) => p.id === taskProjectId);
  const desktop = Boolean(tid) && !compact;
  const entry = cards.find((v) => v.id === tid);
  const parent = parentDetail?.id === (t?.parent_id ?? entry?.parent_id ?? tid) ? parentDetail : null;

  const feedbackError = error || actionError;
  const feedback = busy ? "처리 중…" : feedbackError || msg;

  function detailSessionButton(item: Card, placement: "detail" | "related") {
    if (!item.flow?.session) return null;
    const focus = placement + ":" + item.id;
    return (
      <SessionButton
        task={item}
        colors={c}
        navigation={navigation}
        restoreFocus={() => {
          if (returnFocus.current !== focus) return false;
          returnFocus.current = undefined;
          return true;
        }}
        remember={() => remember(focus)}
      />
    );
  }

  const content = (
    <>
      {!tid && (
        <>
          <View style={{ ...styles.row, gap: 12 }}>
            <BoardButton label="추천 모델 설정" onPress={openModelSettings} colors={c} detailMode={false} disabled={busy} />
            <FontSizeControl colors={c} />
          </View>
          <ProjectBar
            projects={projects}
            pid={pid}
            archived={archived}
            busy={busy}
            colors={c}
            styles={styles}
            call={call}
            act={act}
            onSelectProject={(nextPid) => {
              setPid(nextPid);
              choose("");
            }}
            onToggleArchived={() => {
              choose("");
              setPid("");
              setProjects([]);
              setCards([]);
              setArchived(!archived);
            }}
          />
          {Boolean(error || actionError || msg) && <BoardLine value={error || actionError || msg} colors={c} detailMode={false} />}
          {projects.length > 0 && (
            <NewCardForm
              projects={projects}
              initialProjectId={pid}
              busy={busy}
              colors={c}
              styles={styles}
              detailMode={false}
              call={call}
              act={act}
              onCreated={(cardId, projectId) => {
                if (pid && pid !== projectId) setPid(projectId);
                openCard(cardId);
              }}
            />
          )}
        </>
      )}
      {(settings.saveError || settings.status === "error") && (
        <BoardLine value="보드 설정을 저장하거나 불러오지 못했습니다. 다시 시도하세요." colors={c} detailMode={Boolean(tid)} />
      )}
      {settings.status === "error" && (
        <BoardButton label="보드 설정 다시 읽기" onPress={() => settings.reload()} colors={c} detailMode={Boolean(tid)} />
      )}
      {!tid && boardWidth > 0 && settings.status !== "loading" && (
        <KanbanView
          projects={projects}
          cards={cards}
          visibleRoots={visibleRoots}
          pid={pid}
          period={period}
          stage={stage}
          focusStage={focusStage}
          collapsed={collapsed}
          savedCollapsed={preferences.collapsed}
          expandedCompleted={expandedCompleted}
          sessionStates={sessionStates}
          busy={busy}
          compact={compact}
          loaded={loaded}
          page={page}
          returnFocusRef={returnFocus}
          colors={c}
          styles={styles}
          navigation={navigation}
          onSelectPeriod={(value) => {
            setFocusStage(null);
            void savePreferences({ period: value });
          }}
          onSelectStage={setStage}
          onFocusStageChange={setFocusStage}
          onSaveCollapsed={(next) => void savePreferences({ collapsed: next })}
          onToggleCompleted={toggleCompleted}
          onOpenCard={openCard}
          remember={remember}
        />
      )}
      {t && (
        <CardDetailView
          hostId={host.id}
          task={t}
          parent={parent}
          projects={projects}
          cards={cards}
          questions={questions}
          questionError={questionError}
          sections={sections}
          onToggleSection={toggleSection}
          expandedCompleted={expandedCompleted}
          onToggleCompleted={toggleCompleted}
          sessionStates={sessionStates}
          compact={compact}
          desktop={desktop}
          busy={busy}
          inbox={inbox}
          colors={c}
          styles={styles}
          navigation={navigation}
          openQuestion={openQuestion}
          call={call}
          act={act}
          onOpenCard={openCard}
          onDeleted={(targetId) => choose(targetId)}
          onResetRevision={() => {
            setActionError("");
            notice("");
            reload((n) => n + 1);
          }}
          onNotice={notice}
          onClearError={() => setActionError("")}
          reportError={reportError}
          sessionButton={detailSessionButton}
        />
      )}
    </>
  );

  return (
    <View onLayout={({ nativeEvent }) => setBoardWidth(nativeEvent.layout.width)} style={{ flex: 1, minHeight: 0, backgroundColor: c.surface0 }}>
      {!!tid && (
        <View
          style={{
            paddingHorizontal: boardPadding,
            paddingVertical: 8,
            gap: 6,
            borderBottomWidth: 1,
            borderColor: c.border,
            backgroundColor: c.surface0,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <BoardButton label="← 뒤로" onPress={() => selectPage(trail.current.pop() ?? visit(""))} colors={c} detailMode disabled={busy} />
            <Text numberOfLines={1} style={{ ...styles.fieldLabel, flex: 1 }}>
              {taskProject?.title ?? chosenProject?.title ?? ""}
            </Text>
          </View>
          {!!feedback && (
            <View
              style={{
                ...styles.box,
                padding: 8,
                backgroundColor: c.surface1,
                borderColor: feedbackError && !busy ? c.statusDanger : c.border,
              }}
            >
              <Text
                accessibilityRole={feedbackError && !busy ? "alert" : "text"}
                accessibilityLiveRegion="polite"
                style={{ ...styles.fieldLabel, color: feedbackError && !busy ? c.statusDanger : c.foreground }}
              >
                {(feedbackError && !busy ? "오류 · " : "") + feedback}
              </Text>
            </View>
          )}
        </View>
      )}
      {desktop ? (
        <View style={{ flex: 1, minHeight: 0, flexDirection: "row", gap: 10, paddingHorizontal: boardPadding, paddingVertical: 12 }}>
          <View key={t?.parent_id ?? entry?.parent_id ?? tid} style={{ ...styles.panelSurface, flex: 2, minWidth: 0 }}>
            {parent && t && (
              <ReadingScroll key={tid} page={page} context style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 10 }}>
                <ParentContextPanel
                  task={t}
                  parent={parent}
                  questions={questions}
                  questionError={questionError}
                  sections={sections}
                  onToggleSection={toggleSection}
                  expandedCompleted={expandedCompleted}
                  onToggleCompleted={toggleCompleted}
                  busy={busy}
                  inbox={inbox}
                  colors={c}
                  styles={styles}
                  navigation={navigation}
                  openQuestion={openQuestion}
                  onOpenCard={openCard}
                  onSaved={() => reload((n) => n + 1)}
                  onClearError={() => setActionError("")}
                  onNotice={notice}
                  sessionButton={detailSessionButton}
                />
              </ReadingScroll>
            )}
          </View>
          <View style={{ ...styles.panelSurface, flex: 3, minWidth: 0 }}>
            {t ? (
              <ReadingScroll key={tid} page={page} style={{ flex: 1 }} contentContainerStyle={{ gap: 12, padding: 12 }}>
                {content}
              </ReadingScroll>
            ) : !error && <BoardLine value="카드를 불러오는 중…" colors={c} detailMode />}
          </View>
        </View>
      ) : ((!tid && (!resume || (loaded && settings.status !== "loading" && boardWidth > 0))) || t) ? (
        <ReadingScroll
          key={tid || "kanban"}
          page={page}
          style={{ flex: 1, ...(tid ? { backgroundColor: c.surface1 } : {}) }}
          contentContainerStyle={{ gap: 12, padding: boardPadding }}
        >
          {content}
        </ReadingScroll>
      ) : !error && <BoardLine value="카드를 불러오는 중…" colors={c} detailMode={Boolean(tid)} />}
    </View>
  );
}
