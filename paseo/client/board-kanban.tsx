import { useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import type { RpcInput } from "@getpaseo/plugin";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { card, folderResult, pickFolder, project, rpc, stages, type KanbanCard } from "../shared/board";
import type { SessionState } from "../shared/flow";
import { pressFold } from "../shared/stage-focus";
import { FlowSummary } from "./flow";
import { Text } from "./font-size";
import { SessionButton } from "./session-button";
import {
  BoardButton,
  BoardField,
  BoardLine,
  cardWidth,
  closedLaneWidth,
  DeleteControl,
  DetailPressable,
  gradeLabel,
  KanbanScroll,
  laneBorder,
  lanePadding,
  laneWidth,
  periods,
  stageOrder,
  StatusBadge,
  type BoardColors,
  type BoardStyles,
  type Period,
  type Stage,
  type Visit,
} from "./board-shared";

type ProjectItem = typeof project._output;
type RpcCall = (input: RpcInput<typeof rpc>) => Promise<unknown>;
type ActFn = (fn: () => Promise<void | string>, success?: string) => Promise<void>;

export function NewCardForm({
  projects,
  initialProjectId,
  parentId,
  busy,
  colors,
  styles,
  detailMode,
  call,
  act,
  onCreated,
}: {
  projects: ProjectItem[];
  initialProjectId: string;
  parentId?: string;
  busy: boolean;
  colors: BoardColors;
  styles: BoardStyles;
  detailMode: boolean;
  call: RpcCall;
  act: ActFn;
  onCreated: (cardId: string, projectId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [projectId, setProjectId] = useState(initialProjectId);
  const [newTitle, setNewTitle] = useState("");

  useEffect(() => {
    setProjectId(initialProjectId);
  }, [initialProjectId]);

  const createCard = () =>
    act(async () => {
      if (!projects.some((p) => p.id === projectId)) throw new Error("소속 프로젝트를 선택하세요.");
      const args: Record<string, string> = { project_id: projectId, title: newTitle.trim() };
      if (parentId) args.parent_id = parentId;
      const d = card.parse(await call({ op: "task.create", args }));
      setNewTitle("");
      setOpen(false);
      onCreated(d.id, d.project_id);
    });

  return (
    <View style={{ gap: 8 }}>
      <BoardButton
        label={parentId ? "하위 카드로 분할" : "카드 만들기"}
        onPress={() => {
          setProjectId(initialProjectId);
          setOpen((v) => !v);
          setNewTitle("");
        }}
        colors={colors}
        detailMode={detailMode}
        disabled={busy}
      />
      {open && (
        <View style={detailMode ? styles.detailCard : styles.box}>
          <BoardLine
            value={"소속 프로젝트 · " + (projects.find((p) => p.id === projectId)?.title ?? "선택하세요")}
            colors={colors}
            detailMode={detailMode}
          />
          {!parentId && (
            <View style={styles.row}>
              {projects.map((p) => (
                <BoardButton
                  key={p.id}
                  label={(projectId === p.id ? "✓ " : "") + p.title}
                  onPress={() => setProjectId(p.id)}
                  colors={colors}
                  detailMode={detailMode}
                  disabled={busy}
                />
              ))}
            </View>
          )}
          <BoardField label="새 카드 제목" value={newTitle} onChange={setNewTitle} colors={colors} styles={styles} detailMode={detailMode} />
          <BoardButton
            label="카드 추가"
            onPress={() => void createCard()}
            colors={colors}
            detailMode={detailMode}
            disabled={busy || !newTitle.trim() || !projects.some((p) => p.id === projectId)}
          />
        </View>
      )}
    </View>
  );
}

export function ProjectBar({
  projects,
  pid,
  archived,
  busy,
  colors,
  styles,
  call,
  act,
  onSelectProject,
  onToggleArchived,
}: {
  projects: ProjectItem[];
  pid: string;
  archived: boolean;
  busy: boolean;
  colors: BoardColors;
  styles: BoardStyles;
  call: RpcCall;
  act: ActFn;
  onSelectProject: (nextPid: string) => void;
  onToggleArchived: () => void;
}) {
  const chosenProject = projects.find((p) => p.id === pid);
  const [projectForm, setProjectForm] = useState<"create" | "edit" | null>(null);
  const [title, setTitle] = useState("");
  const [cwd, setCwd] = useState("");
  const [workPaths, setWorkPaths] = useState<string[]>([]);
  const [confirmDelete, setConfirmDelete] = useState("");
  const beginSelection = useRpc(pickFolder);
  const readSelection = useRpc(folderResult);
  const selectionVersion = useRef(0);

  useEffect(() => () => { selectionVersion.current++; }, []);
  useEffect(() => {
    setProjectForm(null);
    setConfirmDelete("");
    selectionVersion.current++;
  }, [pid, archived]);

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

  const saveProject = () =>
    act(async () => {
      const editing = projectForm === "edit";
      const p = project.parse(
        await call({
          op: editing ? "project.edit" : "project.create",
          args: { ...(editing ? { id: pid } : {}), title, cwd, work_paths: workPaths },
        }),
      );
      onSelectProject(p.id);
      setProjectForm(null);
      setTitle("");
      setCwd("");
    });

  return (
    <View style={{ gap: 8 }}>
      <BoardLine value={chosenProject?.title ?? "전체 프로젝트"} bold colors={colors} detailMode={false} />
      <View style={styles.row}>
        <BoardButton label="전체 프로젝트" onPress={() => onSelectProject("")} colors={colors} detailMode={false} disabled={busy} />
        {projects.map((p) => (
          <BoardButton
            key={p.id}
            label={p.title}
            onPress={() => onSelectProject(p.id)}
            colors={colors}
            detailMode={false}
            disabled={busy}
          />
        ))}
        <BoardButton
          label={archived ? "활성 프로젝트 보기" : "보관된 프로젝트"}
          onPress={onToggleArchived}
          colors={colors}
          detailMode={false}
          disabled={busy}
        />
        {!archived && (
          <BoardButton
            label="프로젝트 만들기"
            onPress={() => {
              setConfirmDelete("");
              setWorkPaths([]);
              setProjectForm("create");
              setTitle("");
              setCwd("");
            }}
            colors={colors}
            detailMode={false}
            disabled={busy}
          />
        )}
        {chosenProject && (
          <BoardButton
            label="프로젝트 편집"
            onPress={() => {
              setConfirmDelete("");
              setWorkPaths(chosenProject.work_paths);
              setProjectForm("edit");
              setTitle(chosenProject.title);
              setCwd(chosenProject.cwd || "");
            }}
            colors={colors}
            detailMode={false}
            disabled={busy}
          />
        )}
      </View>
      {projectForm && (
        <View style={styles.box}>
          <BoardField label="프로젝트 이름" value={title} onChange={setTitle} colors={colors} styles={styles} detailMode={false} />
          <BoardLine value={"프로젝트 폴더 · " + (cwd || "전용 폴더 자동 생성")} colors={colors} detailMode={false} />
          <BoardButton label="프로젝트 폴더 선택" onPress={() => void openPicker("project", cwd)} colors={colors} detailMode={false} disabled={busy} />
          {!!cwd && <BoardButton label="선택 해제" onPress={() => setCwd("")} colors={colors} detailMode={false} disabled={busy} />}
          {workPaths.map((path) => (
            <View key={path} style={styles.row}>
              <BoardLine value={path} colors={colors} detailMode={false} />
              <BoardButton label="제거" onPress={() => setWorkPaths(workPaths.filter((p) => p !== path))} colors={colors} detailMode={false} disabled={busy} />
            </View>
          ))}
          <BoardButton
            label="작업 폴더 추가"
            onPress={() => void openPicker("work", workPaths[workPaths.length - 1] || cwd)}
            colors={colors}
            detailMode={false}
            disabled={busy}
          />
          <View style={styles.row}>
            <BoardButton label="프로젝트 저장" onPress={() => void saveProject()} colors={colors} detailMode={false} disabled={busy} />
            {projectForm === "edit" && chosenProject && (
              <BoardButton
                label={archived ? "프로젝트 복원" : "프로젝트 보관"}
                onPress={() =>
                  void act(async () => {
                    await call({ op: archived ? "project.restore" : "project.archive", args: { id: chosenProject.id } });
                    onSelectProject("");
                  }, archived ? "프로젝트를 복원했습니다." : "프로젝트를 보관했습니다.")
                }
                colors={colors}
                detailMode={false}
                disabled={busy}
              />
            )}
            <BoardButton
              label="취소"
              onPress={() => {
                setProjectForm(null);
                setConfirmDelete("");
              }}
              colors={colors}
              detailMode={false}
              disabled={busy}
            />
          </View>
          {projectForm === "edit" && chosenProject && (
            <DeleteControl
              kind="프로젝트"
              item={chosenProject}
              confirmDelete={confirmDelete}
              onConfirmOpen={setConfirmDelete}
              onCancel={() => setConfirmDelete("")}
              onRemove={() =>
                void act(async () => {
                  await call({ op: "project.delete", args: { id: chosenProject.id } });
                  onSelectProject(projects.find((p) => p.id !== chosenProject.id)?.id ?? "");
                }, "프로젝트를 삭제했습니다.")
              }
              busy={busy}
              colors={colors}
              styles={styles}
              detailMode={false}
            />
          )}
        </View>
      )}
      {chosenProject && <BoardLine value={"프로젝트 폴더 · " + (chosenProject.cwd || "전용 작업 폴더")} colors={colors} detailMode={false} />}
      {chosenProject?.work_paths.map((path) => (
        <View key={path}><BoardLine value={"작업 폴더 · " + path} colors={colors} detailMode={false} /></View>
      ))}
    </View>
  );
}

export function KanbanView({
  projects,
  cards,
  visibleRoots,
  pid,
  period,
  stage,
  focusStage,
  collapsed,
  savedCollapsed,
  expandedCompleted,
  sessionStates,
  busy,
  compact,
  loaded,
  page,
  returnFocusRef,
  colors,
  styles,
  navigation,
  onSelectPeriod,
  onSelectStage,
  onFocusStageChange,
  onSaveCollapsed,
  onToggleCompleted,
  onOpenCard,
  remember,
}: {
  projects: ProjectItem[];
  cards: KanbanCard[];
  visibleRoots: Set<string>;
  pid: string;
  period: Period;
  stage: Stage;
  focusStage: Stage | null;
  collapsed: Stage[];
  savedCollapsed: Stage[];
  expandedCompleted: Set<string>;
  sessionStates: Record<string, SessionState>;
  busy: boolean;
  compact: boolean;
  loaded: boolean;
  page: Visit;
  returnFocusRef: { current: string | undefined };
  colors: BoardColors;
  styles: BoardStyles;
  navigation: PluginScreenProps["navigation"];
  onSelectPeriod: (value: Period) => void;
  onSelectStage: (value: Stage) => void;
  onFocusStageChange: (next: Stage | null) => void;
  onSaveCollapsed: (next: Stage[]) => void;
  onToggleCompleted: (scope: string) => void;
  onOpenCard: (id: string) => void;
  remember: (focus: string, listStage?: Stage) => () => void;
}) {
  const { lanes, childrenByParent, projectTitles, completedByProject } = useMemo(() => {
    const lanes: Record<Stage, KanbanCard[]> = { todo: [], running: [], awaiting: [], done: [] };
    const childrenByParent = new Map<string, KanbanCard[]>();
    const completedByProject = new Map<string, KanbanCard[]>();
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

  const stageLabel = (key: Stage) => stages[key] + " " + lanes[key].length + "개";
  const stateOf = (task: KanbanCard) => (task.flow?.session ? sessionStates[task.flow.session.chat_url] : undefined);
  const rootStage = (id: string) => {
    const task = cards.find((item) => item.id === id);
    return task?.parent_id ? cards.find((item) => item.id === task.parent_id)?.status : task?.status;
  };

  function sessionButton(task: KanbanCard) {
    if (!task.flow?.session) return null;
    const focus = "list:" + task.id;
    return (
      <SessionButton
        task={task}
        colors={colors}
        navigation={navigation}
        restoreFocus={() => {
          if (returnFocusRef.current !== focus) return false;
          returnFocusRef.current = undefined;
          return true;
        }}
        remember={() => remember(focus, rootStage(task.id))}
      />
    );
  }

  function restoreCardFocus(id: string) {
    if (page.cardFocus === id) return () => { page.cardFocus = undefined; };
  }

  function boardCard(task: KanbanCard) {
    const children = childrenByParent.get(task.id) ?? [];
    return (
      <View key={task.id} style={{ ...styles.box, width: cardWidth, padding: 0, gap: 0, backgroundColor: colors.surface0 }}>
        <DetailPressable
          focusColor={colors.accent}
          accessibilityRole="button"
          accessibilityLabel={task.title}
          accessibilityHint="카드 상세 및 실행 이력 열기"
          restoreFocus={restoreCardFocus(task.id)}
          disabled={busy}
          onPress={() => onOpenCard(task.id)}
          style={({ pressed }) => ({ padding: 11, gap: 7, backgroundColor: pressed ? colors.surface2 : colors.surface0, borderRadius: 8 })}
        >
          {!pid && <Text style={styles.metadata}>{projectTitles.get(task.project_id)}</Text>}
          <Text style={{ color: colors.foreground, fontSize: 15, lineHeight: 22, fontWeight: "700" }}>{task.title}</Text>
          <View style={{ ...styles.row, alignItems: "center" }}>
            <StatusBadge status={task.status} styles={styles} />
            <Text style={{ ...styles.metadata, ...styles.pill }}>{gradeLabel(task.grade)}</Text>
          </View>
          {children.length > 0 && (
            <Text style={styles.metadata}>
              {"하위 카드 " + children.filter((child) => child.status === "done").length + "/" + children.length + " 완료"}
            </Text>
          )}
          <FlowSummary task={task} state={stateOf(task)} colors={colors} />
          <Text style={styles.metadata}>카드 상세 열기 ›</Text>
        </DetailPressable>
        {task.flow?.session && <View style={{ paddingHorizontal: 11, paddingBottom: 9 }}>{sessionButton(task)}</View>}
        {children.map((child) => (
          <View key={child.id} style={{ borderTopWidth: 1, borderColor: colors.border }}>
            <DetailPressable
              focusColor={colors.accent}
              accessibilityRole="button"
              disabled={busy}
              onPress={() => onOpenCard(child.id)}
              restoreFocus={restoreCardFocus(child.id)}
              style={({ pressed }) => ({
                paddingHorizontal: 11,
                paddingVertical: 9,
                gap: 4,
                backgroundColor: pressed ? colors.surface2 : colors.surface0,
                borderBottomLeftRadius: 8,
                borderBottomRightRadius: 8,
              })}
            >
              <Text style={{ color: colors.foreground, fontSize: 13, lineHeight: 19 }}>{child.title}</Text>
              <Text style={styles.metadata}>{stages[child.status] + " · " + gradeLabel(child.grade)}</Text>
              <FlowSummary task={child} state={stateOf(child)} colors={colors} />
            </DetailPressable>
            {child.flow?.session && <View style={{ paddingHorizontal: 11, paddingBottom: 9 }}>{sessionButton(child)}</View>}
          </View>
        ))}
      </View>
    );
  }

  function lane(key: Stage) {
    const group = lanes[key];
    const closed = collapsed.includes(key);
    const target = page.cardFocus ?? (returnFocusRef.current?.startsWith("list:") ? returnFocusRef.current.slice(5) : undefined);
    const task = cards.find((item) => item.id === target);
    const root = task?.parent_id ? cards.find((item) => item.id === task.parent_id) : task;
    const reachable = root && visibleRoots.has(root.id) && !collapsed.includes(root.status) &&
      (!compact || stage === root.status) && (root.status !== "done" || expandedCompleted.has(root.project_id));
    const fallback = loaded && target && !reachable && key === (compact ? stage : page.focusStage ?? root?.status);
    return (
      <View
        key={key}
        style={{
          ...styles.box,
          width: closed ? closedLaneWidth : laneWidth,
          flexShrink: 0,
          padding: lanePadding,
          borderWidth: laneBorder,
          gap: 8,
          backgroundColor: colors.surface1,
        }}
      >
        <DetailPressable
          focusColor={colors.accent}
          accessibilityRole="button"
          accessibilityLabel={stageLabel(key) + (closed ? " 펼치기" : " 접기")}
          accessibilityState={{ expanded: !closed }}
          aria-expanded={!closed}
          restoreFocus={fallback ? () => { page.cardFocus = undefined; returnFocusRef.current = undefined; } : undefined}
          onPress={() => {
            const next = pressFold(savedCollapsed, key, focusStage);
            onFocusStageChange(next.focus);
            if (next.saved) onSaveCollapsed(next.saved);
          }}
          style={{ flexDirection: "row", alignItems: "center", gap: 7, paddingHorizontal: 3, minHeight: 28 }}
        >
          <Text style={{ color: colors.foreground, fontWeight: "700", flex: 1 }}>{stages[key]}</Text>
          <Text style={{ ...styles.metadata, ...styles.pill, fontVariant: ["tabular-nums"] }}>{group.length}</Text>
          <Text style={styles.metadata}>{closed ? "＋" : "−"}</Text>
        </DetailPressable>
        {!closed && (
          <>
            {!group.length && <Text style={{ ...styles.metadata, padding: 8 }}>카드 없음</Text>}
            {key === "done"
              ? Array.from(completedByProject, ([projectId, completed]) => {
                  const expanded = expandedCompleted.has(projectId);
                  return (
                    <View key={projectId} style={{ gap: 8 }}>
                      <BoardButton
                        label={(pid ? "완료 카드" : projectTitles.get(projectId) + " 완료 카드") + " " + completed.length + "개 " + (expanded ? "접기" : "펼치기")}
                        onPress={() => onToggleCompleted(projectId)}
                        colors={colors}
                        detailMode={false}
                        expanded={expanded}
                      />
                      {expanded && completed.map(boardCard)}
                    </View>
                  );
                })
              : group.map(boardCard)}
          </>
        )}
      </View>
    );
  }

  return (
    <>
      <View accessibilityLabel="조회 기간" style={styles.row}>
        {(Object.keys(periods) as Period[]).map((value) => (
          <DetailPressable
            key={value}
            focusColor={colors.accent}
            accessibilityRole="button"
            aria-pressed={period === value}
            accessibilityState={{ selected: period === value }}
            onPress={() => onSelectPeriod(value)}
            style={{
              ...styles.pill,
              padding: 8,
              borderWidth: 1,
              borderColor: period === value ? colors.accent : colors.border,
              backgroundColor: period === value ? colors.accent : colors.surface0,
            }}
          >
            <Text style={{ color: period === value ? colors.accentForeground : colors.foreground }}>{periods[value]}</Text>
          </DetailPressable>
        ))}
      </View>
      {compact && (
        <View accessibilityLabel="카드 상태" style={{ ...styles.row, alignItems: "stretch" }}>
          {stageOrder.map((key) => {
            const selected = stage === key;
            return (
              <DetailPressable
                key={key}
                focusColor={colors.accent}
                accessibilityRole="button"
                accessibilityLabel={stageLabel(key)}
                accessibilityState={{ selected }}
                aria-pressed={selected}
                onPress={() => {
                  if (selected) return;
                  page.x = 0;
                  onSelectStage(key);
                }}
                style={{
                  ...styles.pill,
                  flexGrow: 1,
                  flexBasis: 94,
                  minHeight: 40,
                  justifyContent: "center",
                  alignItems: "center",
                  borderWidth: 1,
                  borderColor: selected ? colors.accent : colors.border,
                  backgroundColor: selected ? colors.accent : colors.surface0,
                }}
              >
                <Text style={{ color: selected ? colors.accentForeground : colors.foreground, fontWeight: selected ? "700" : "500", textAlign: "center" }}>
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
    </>
  );
}
