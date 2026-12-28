import { useEffect, useState } from "react";
import { View } from "react-native";
import type { RpcInput } from "@getpaseo/plugin";
import { type PluginScreenProps } from "@getpaseo/plugin/client";
import { copyText } from "@getpaseo/plugin/client/ui";
import { card, grades, project, rpc, stages, type Card, type Detail, type KanbanCard } from "../shared/board";
import { questionsOf } from "../shared/chat-cards";
import type { Decision, Inbox } from "../shared/decision-inbox";
import type { SessionState } from "../shared/flow";
import { Question, savedMessage, useSaveQuestion } from "./decisions";
import { FlowPanel } from "./flow";
import { Text } from "./font-size";
import { SessionButton } from "./session-button";
import { NewCardForm } from "./board-kanban";
import {
  blank,
  BoardButton,
  BoardField,
  BoardLine,
  DeleteControl,
  DetailPressable,
  gradeLabel,
  names,
  ResourceLink,
  runMode,
  runState,
  split,
  StatusBadge,
  type BoardColors,
  type BoardStyles,
} from "./board-shared";

type ProjectItem = typeof project._output;
type RpcCall = (input: RpcInput<typeof rpc>) => Promise<unknown>;
type ActFn = (fn: () => Promise<void | string>, success?: string) => Promise<void>;

export function DecisionPanel({
  task,
  questions,
  questionError,
  sections,
  onToggleSection,
  inbox,
  colors,
  styles,
  navigation,
  openQuestion,
  onSaved,
  onClearError,
  onNotice,
}: {
  task: Detail;
  questions: Decision[] | undefined;
  questionError: string;
  sections: Record<string, boolean>;
  onToggleSection: (key: string) => void;
  inbox: Inbox;
  colors: BoardColors;
  styles: BoardStyles;
  navigation: PluginScreenProps["navigation"];
  openQuestion?: (id: string) => void;
  onSaved: () => void;
  onClearError: () => void;
  onNotice: (message: string) => void;
}) {
  const saveQuestion = useSaveQuestion(inbox);
  const { pending, finished } = questionsOf(questions, task.id);
  const undelivered = finished.filter((item) => item.delivery === "failed" && !item.context.closed && !item.context.superseded_by);
  const settled = finished.filter((item) => !undelivered.includes(item));

  const renderQuestion = (item: Decision) => (
    <Question
      key={item.id}
      item={item}
      colors={colors}
      navigation={navigation}
      currentChat={task.flow?.session?.chat_url}
      link={openQuestion && { title: "내 결정에서 보기", open: () => openQuestion(item.id) }}
      save={async (op, args) => {
        onClearError();
        await saveQuestion(op, args);
        if (op !== "decision.retry") onNotice(savedMessage(op));
        onSaved();
      }}
    />
  );

  return (
    <View style={{ gap: 10 }}>
      <Text accessibilityRole="header" style={styles.sectionTitle}>
        {"내 결정" + (pending.length ? " · 답변 대기 " + pending.length + "건" : "") + (undelivered.length ? " · 전달 실패 " + undelivered.length + "건" : "")}
      </Text>
      {!!questionError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{questionError}</Text>}
      {!questions && !questionError && <Text style={styles.metadata}>질문을 불러오는 중…</Text>}
      {questions && !pending.length && !undelivered.length && <Text style={styles.metadata}>답을 기다리는 결정이 없습니다.</Text>}
      {pending.map(renderQuestion)}
      {undelivered.map(renderQuestion)}
      {settled.length > 0 && (
        <BoardButton
          label={`지난 결정 ${settled.length}건 ${sections.answered ? "접기" : "보기"}`}
          onPress={() => onToggleSection("answered")}
          colors={colors}
          detailMode
          expanded={Boolean(sections.answered)}
        />
      )}
      {sections.answered && settled.map((item) => (
        <View key={item.id} style={{ ...styles.detailCard, padding: 12, gap: 6 }}>
          <BoardLine value={item.question} bold colors={colors} detailMode />
          <BoardLine
            value={[
              item.answer !== null ? "답변 · " + item.answer : item.context.closed ? "답하지 않고 닫음" : "새 요청으로 교체됨",
              item.context.reason && "사유 · " + item.context.reason,
              item.context.closed && "닫은 사유 · " + item.context.closed.reason + " (세션에 보내지 않음)",
            ].filter(Boolean).join("\n")}
            colors={colors}
            detailMode
          />
          {openQuestion && (
            <BoardButton label="내 결정에서 보기" onPress={() => openQuestion(item.id)} colors={colors} detailMode />
          )}
        </View>
      ))}
    </View>
  );
}

function ChildCardButton({
  child,
  currentTid,
  busy,
  colors,
  styles,
  onOpenCard,
  sessionButton,
}: {
  child: Card;
  currentTid: string;
  busy: boolean;
  colors: BoardColors;
  styles: BoardStyles;
  onOpenCard: (id: string) => void;
  sessionButton: (task: Card, placement: "related") => React.ReactNode;
}) {
  return (
    <View style={{ gap: 4 }}>
      <DetailPressable
        focusColor={colors.accent}
        accessibilityRole="button"
        accessibilityLabel={child.title + " · " + stages[child.status] + " · " + gradeLabel(child.grade)}
        accessibilityState={{ selected: child.id === currentTid, disabled: busy }}
        disabled={busy}
        onPress={() => onOpenCard(child.id)}
        style={({ pressed }) => ({
          ...styles.detailCard,
          padding: 10,
          gap: 5,
          backgroundColor: pressed ? colors.surface2 : colors.surface0,
          borderColor: child.id === currentTid ? colors.accent : colors.border,
        })}
      >
        <Text numberOfLines={2} style={styles.sectionTitle}>{child.title}</Text>
        <View style={styles.row}>
          <StatusBadge status={child.status} styles={styles} />
          <Text style={{ ...styles.metadata, ...styles.pill }}>{gradeLabel(child.grade)}</Text>
        </View>
      </DetailPressable>
      {sessionButton(child, "related")}
    </View>
  );
}

function BodyEditor({
  task,
  baseRevision,
  frozen,
  bodyFolded,
  sections,
  onToggleSection,
  busy,
  colors,
  styles,
  call,
  act,
  onSynced,
  onResetRevision,
}: {
  task: Detail;
  baseRevision: number;
  frozen: boolean;
  bodyFolded: boolean;
  sections: Record<string, boolean>;
  onToggleSection: (key: string) => void;
  busy: boolean;
  colors: BoardColors;
  styles: BoardStyles;
  call: RpcCall;
  act: ActFn;
  onSynced: (revision: number) => void;
  onResetRevision: () => void;
}) {
  const [draft, setDraft] = useState(() => ({ ...task, links: task.links.join("\n") }));
  const [loadedKey, setLoadedKey] = useState(task.id);
  const [pendingSyncFrom, setPendingSyncFrom] = useState<Detail | null>(null);

  useEffect(() => {
    if (loadedKey !== task.id || (pendingSyncFrom && pendingSyncFrom !== task)) {
      setDraft({ ...task, links: task.links.join("\n") });
      setLoadedKey(task.id);
      setPendingSyncFrom(null);
      onSynced(task.revision);
    }
  }, [task, loadedKey, pendingSyncFrom, onSynced]);

  // Reset local draft on card switch immediately to avoid flashing stale fields.
  const shownDraft = loadedKey === task.id ? draft : { ...blank, ...task, links: task.links.join("\n") };

  function bodyField(key: keyof typeof names) {
    const folded = task.parent_id && (key === "spec" || key === "decisions");
    const label = folded ? (key === "spec" ? "상세 명세" : "결정 이유") : names[key];
    if (frozen && (key === "title" || key === "links")) return null;
    return (
      <View key={key} style={{ gap: 6 }}>
        {folded && (
          <BoardButton
            label={label}
            onPress={() => onToggleSection(key)}
            colors={colors}
            detailMode
            expanded={Boolean(sections[key])}
          />
        )}
        {(!folded || sections[key]) && (frozen ? (
          <>
            {!folded && <Text style={styles.fieldLabel}>{label}</Text>}
            <BoardLine value={String(task[key] || "—")} colors={colors} detailMode />
          </>
        ) : (
          <BoardField
            label={label}
            value={shownDraft[key]}
            onChange={(value) => setDraft((current) => ({ ...(loadedKey === task.id ? current : shownDraft), [key]: value }))}
            colors={colors}
            styles={styles}
            detailMode
            multi={key !== "title"}
            showLabel={!folded}
          />
        ))}
      </View>
    );
  }

  return (
    <View style={styles.detailCard}>
      {bodyFolded ? (
        <BoardButton
          label={(frozen ? "저장된 본문" : "본문 편집") + (sections.body ? " 접기" : " 펼치기")}
          onPress={() => onToggleSection("body")}
          colors={colors}
          detailMode
          expanded={Boolean(sections.body)}
        />
      ) : (
        <Text accessibilityRole="header" style={styles.sectionTitle}>{frozen ? "저장된 본문" : "본문 편집"}</Text>
      )}
      {(!bodyFolded || sections.body) && (
        <>
          {(Object.keys(names) as (keyof typeof names)[]).map(bodyField)}
          {!frozen && (
            <View accessibilityRole="radiogroup" accessibilityLabel="작업 등급" style={{ gap: 6 }}>
              <Text style={styles.fieldLabel}>작업 등급 선택</Text>
              <View style={styles.row}>
                {grades.map((grade) => {
                  const checked = shownDraft.grade === grade;
                  return (
                    <DetailPressable
                      key={grade}
                      focusColor={colors.accent}
                      accessibilityRole="radio"
                      accessibilityLabel={grade || "미지정"}
                      aria-checked={checked}
                      accessibilityState={{ checked, disabled: busy }}
                      disabled={busy}
                      onPress={() => setDraft((current) => ({ ...(loadedKey === task.id ? current : shownDraft), grade }))}
                      style={({ pressed }) => ({
                        minHeight: 36,
                        justifyContent: "center",
                        paddingVertical: 6,
                        paddingHorizontal: 10,
                        borderWidth: 1,
                        borderColor: checked ? colors.accent : colors.border,
                        borderRadius: 6,
                        backgroundColor: checked || pressed ? colors.surface2 : colors.surface0,
                      })}
                    >
                      <BoardLine value={(checked ? "✓ " : "") + (grade || "미지정")} bold={checked} colors={colors} detailMode />
                    </DetailPressable>
                  );
                })}
              </View>
            </View>
          )}
          {!frozen && (
            <View style={styles.row}>
              <BoardButton
                label="본문 저장"
                onPress={() =>
                  void act(async () => {
                    const args = {
                      ...Object.fromEntries(Object.keys(names).map((k) => [k, shownDraft[k as keyof typeof names]])),
                      id: task.id,
                      grade: shownDraft.grade,
                      links: split(shownDraft.links),
                      expected_revision: baseRevision,
                    };
                    await call({ op: "task.edit", args });
                    setPendingSyncFrom(task);
                  })
                }
                colors={colors}
                detailMode
                disabled={busy}
                tone="primary"
              />
              <BoardButton
                label="저장된 본문 다시 읽기"
                onPress={() => {
                  setPendingSyncFrom(task);
                  onResetRevision();
                }}
                colors={colors}
                detailMode
                disabled={busy}
              />
            </View>
          )}
        </>
      )}
    </View>
  );
}

function DependencyEditor({
  task,
  baseRevision,
  resetEpoch,
  peers,
  expandedCompleted,
  onToggleCompleted,
  busy,
  colors,
  styles,
  call,
  act,
  onSaved,
}: {
  task: Detail;
  baseRevision: number;
  resetEpoch: number;
  peers: KanbanCard[];
  expandedCompleted: Set<string>;
  onToggleCompleted: (scope: string) => void;
  busy: boolean;
  colors: BoardColors;
  styles: BoardStyles;
  call: RpcCall;
  act: ActFn;
  onSaved: (nextRevision: number) => void;
}) {
  const [deps, setDeps] = useState<string[]>(task.after);
  const [syncedKey, setSyncedKey] = useState(`${task.id}:${resetEpoch}`);
  const currentKey = `${task.id}:${resetEpoch}`;

  useEffect(() => {
    if (syncedKey !== currentKey) {
      setDeps(task.after);
      setSyncedKey(currentKey);
    }
  }, [currentKey, syncedKey, task.after]);

  const activeDeps = syncedKey === currentKey ? deps : task.after;
  const completedCandidate = (v: KanbanCard) => v.status === "done" && !task.after.includes(v.id);
  const completedPeers = peers.filter(completedCandidate);
  const depsScope = "deps:" + task.id;
  const expanded = expandedCompleted.has(depsScope);

  const dependencyButton = (v: KanbanCard) => (
    <BoardButton
      key={v.id}
      label={(activeDeps.includes(v.id) ? "☑ " : "☐ ") + v.title}
      onPress={() =>
        setDeps((ids) => {
          const base = syncedKey === currentKey ? ids : task.after;
          return base.includes(v.id) ? base.filter((id) => id !== v.id) : [...base, v.id];
        })
      }
      colors={colors}
      detailMode
      disabled={busy}
    />
  );

  return (
    <View style={styles.detailCard}>
      <Text accessibilityRole="header" style={styles.sectionTitle}>선행 카드</Text>
      <View style={styles.row}>
        {peers.filter((v) => !completedCandidate(v)).map(dependencyButton)}
        {completedPeers.length > 0 && (
          <BoardButton
            label={"완료된 선행 후보 " + completedPeers.length + "개 " + (expanded ? "접기" : "펼치기")}
            onPress={() => onToggleCompleted(depsScope)}
            colors={colors}
            detailMode
            expanded={expanded}
            disabled={busy}
          />
        )}
        {expanded && completedPeers.map(dependencyButton)}
      </View>
      <BoardButton
        label="선후 관계 저장"
        onPress={() =>
          void act(async () => {
            const saved = card.parse(await call({
              op: "task.depend",
              args: { id: task.id, after: activeDeps, expected_revision: baseRevision },
            }));
            setDeps(saved.after);
            onSaved(saved.revision);
          })
        }
        colors={colors}
        detailMode
        disabled={busy}
      />
    </View>
  );
}

export function ParentContextPanel({
  task,
  parent,
  questions,
  questionError,
  sections,
  onToggleSection,
  expandedCompleted,
  onToggleCompleted,
  busy,
  inbox,
  colors,
  styles,
  navigation,
  openQuestion,
  onOpenCard,
  onSaved,
  onClearError,
  onNotice,
  sessionButton,
}: {
  task: Detail;
  parent: Detail;
  questions: Decision[] | undefined;
  questionError: string;
  sections: Record<string, boolean>;
  onToggleSection: (key: string) => void;
  expandedCompleted: Set<string>;
  onToggleCompleted: (scope: string) => void;
  busy: boolean;
  inbox: Inbox;
  colors: BoardColors;
  styles: BoardStyles;
  navigation: PluginScreenProps["navigation"];
  openQuestion?: (id: string) => void;
  onOpenCard: (id: string) => void;
  onSaved: () => void;
  onClearError: () => void;
  onNotice: (message: string) => void;
  sessionButton: (task: Card, placement: "related") => React.ReactNode;
}) {
  const completedChildren = parent.children.filter((ch) => ch.status === "done");
  const expanded = expandedCompleted.has(parent.id);
  return (
    <>
      <DecisionPanel
        task={task}
        questions={questions}
        questionError={questionError}
        sections={sections}
        onToggleSection={onToggleSection}
        inbox={inbox}
        colors={colors}
        styles={styles}
        navigation={navigation}
        openQuestion={openQuestion}
        onSaved={onSaved}
        onClearError={onClearError}
        onNotice={onNotice}
      />
      <View style={styles.detailCard}>
        <Text accessibilityRole="header" style={styles.sectionTitle}>상위 카드</Text>
        <BoardButton label={parent.title} onPress={() => onOpenCard(parent.id)} colors={colors} detailMode maxLines={2} disabled={busy} />
        <Text accessibilityRole="header" style={styles.sectionTitle}>상위 목표</Text>
        {[parent.why, parent.what].filter(Boolean).map((goal, index) => (
          <View key={index}><BoardLine value={goal} colors={colors} detailMode /></View>
        ))}
        {!parent.why && !parent.what && <BoardLine value={parent.instruction || "—"} colors={colors} detailMode />}
        <Text accessibilityRole="header" style={styles.sectionTitle}>인수조건</Text>
        <BoardLine value={parent.acceptance || "—"} colors={colors} detailMode />
      </View>
      {parent.children.length > 0 && <Text accessibilityRole="header" style={styles.sectionTitle}>하위 작업</Text>}
      {parent.children.filter((ch) => ch.status !== "done").map((ch) => (
        <ChildCardButton
          key={ch.id}
          child={ch}
          currentTid={task.id}
          busy={busy}
          colors={colors}
          styles={styles}
          onOpenCard={onOpenCard}
          sessionButton={sessionButton}
        />
      ))}
      {completedChildren.length > 0 && (
        <BoardButton
          label={"완료한 하위 카드 " + completedChildren.length + "개 " + (expanded ? "접기" : "펼치기")}
          onPress={() => onToggleCompleted(parent.id)}
          colors={colors}
          detailMode
          expanded={expanded}
          disabled={busy}
        />
      )}
      {expanded && completedChildren.map((ch) => (
        <ChildCardButton
          key={ch.id}
          child={ch}
          currentTid={task.id}
          busy={busy}
          colors={colors}
          styles={styles}
          onOpenCard={onOpenCard}
          sessionButton={sessionButton}
        />
      ))}
    </>
  );
}

export function CardDetailView({
  hostId,
  task,
  parent,
  projects,
  cards,
  questions,
  questionError,
  sections,
  onToggleSection,
  expandedCompleted,
  onToggleCompleted,
  sessionStates,
  compact,
  desktop,
  busy,
  inbox,
  colors,
  styles,
  navigation,
  openQuestion,
  call,
  act,
  onOpenCard,
  onDeleted,
  onResetRevision,
  onNotice,
  onClearError,
  reportError,
  sessionButton,
}: {
  hostId: string;
  task: Detail;
  parent: Detail | null;
  projects: ProjectItem[];
  cards: KanbanCard[];
  questions: Decision[] | undefined;
  questionError: string;
  sections: Record<string, boolean>;
  onToggleSection: (key: string) => void;
  expandedCompleted: Set<string>;
  onToggleCompleted: (scope: string) => void;
  sessionStates: Record<string, SessionState>;
  compact: boolean;
  desktop: boolean;
  busy: boolean;
  inbox: Inbox;
  colors: BoardColors;
  styles: BoardStyles;
  navigation: PluginScreenProps["navigation"];
  openQuestion?: (id: string) => void;
  call: RpcCall;
  act: ActFn;
  onOpenCard: (id: string) => void;
  onDeleted: (targetId: string) => void;
  onResetRevision: () => void;
  onNotice: (message: string) => void;
  onClearError: () => void;
  reportError: (reason: unknown) => void;
  sessionButton: (item: Card, placement: "detail" | "related") => React.ReactNode;
}) {
  const [confirmDelete, setConfirmDelete] = useState("");
  const [baseRevision, setBaseRevision] = useState(task.revision);
  const [revCardId, setRevCardId] = useState(task.id);
  const [resetEpoch, setResetEpoch] = useState(0);
  useEffect(() => {
    setConfirmDelete("");
    if (revCardId !== task.id) {
      setRevCardId(task.id);
      setBaseRevision(task.revision);
      setResetEpoch(0);
    }
  }, [task.id, task.revision, revCardId]);
  const shownBaseRevision = revCardId === task.id ? baseRevision : task.revision;

  const frozen = task.status === "done";
  const bodyFolded = desktop && !task.parent_id;
  const completedChildren = task.children.filter((child) => child.status === "done");
  const peers = cards.filter((v) => v.project_id === task.project_id && v.id !== task.id && v.parent_id === task.parent_id);
  const stateOf = (item: Card) => (item.flow?.session ? sessionStates[item.flow.session.chat_url] : undefined);

  function openChat(agentId: string) {
    if (!navigation) {
      reportError("이 클라이언트에서 담당 대화를 열 수 없습니다.");
      return;
    }
    navigation.openAgent({ agentId, serverId: hostId, focusHost: true });
  }

  const editor = (
    <BodyEditor
      task={task}
      baseRevision={shownBaseRevision}
      frozen={frozen}
      bodyFolded={bodyFolded}
      sections={sections}
      onToggleSection={onToggleSection}
      busy={busy}
      colors={colors}
      styles={styles}
      call={call}
      act={act}
      onSynced={setBaseRevision}
      onResetRevision={() => {
        setResetEpoch((n) => n + 1);
        onResetRevision();
      }}
    />
  );

  const childrenExpanded = expandedCompleted.has(task.id);

  return (
    <>
      <View style={styles.detailCard}>
        <View style={{ ...styles.row, alignItems: "center" }}>
          <StatusBadge status={task.status} styles={styles} />
          <Text style={{ ...styles.metadata, ...styles.pill }}>{gradeLabel(task.grade)}</Text>
          <Text style={styles.metadata}>
            {"본문 v" + shownBaseRevision + (shownBaseRevision === task.revision ? "" : " · 새 판본 v" + task.revision)}
          </Text>
        </View>
        <View style={{ ...styles.row, alignItems: "center", justifyContent: "space-between" }}>
          <Text
            accessibilityRole="header"
            selectable
            style={{ color: colors.foreground, flexShrink: 1, fontSize: compact ? 22 : 24, lineHeight: compact ? 30 : 32, fontWeight: "700" }}
          >
            {task.title}
          </Text>
          {sessionButton(task, "detail")}
        </View>
        <View style={{ ...styles.row, alignItems: "center" }}>
          <Text selectable style={{ ...styles.metadata, flexShrink: 1 }}>{"카드 ID · " + task.id}</Text>
          <BoardButton
            label="ID 복사"
            onPress={() =>
              void copyText(task.id)
                .then(() => {
                  onClearError();
                  onNotice("카드 ID를 복사했습니다.");
                })
                .catch(reportError)
            }
            colors={colors}
            detailMode
            disabled={busy}
          />
        </View>
      </View>

      {compact && parent && parent.id !== task.id && (
        <View style={styles.contextPanel}>
          <Text accessibilityRole="header" style={styles.sectionTitle}>상위 카드</Text>
          <BoardButton
            label={parent.title}
            onPress={() => onToggleSection("parent")}
            colors={colors}
            detailMode
            expanded={Boolean(sections.parent)}
            maxLines={2}
          />
          {sections.parent && (
            <View style={styles.detailCard}>
              <Text accessibilityRole="header" style={styles.sectionTitle}>목표</Text>
              <BoardLine value={parent.what || parent.instruction || "미입력"} colors={colors} detailMode />
              {!!parent.why && <BoardLine value={parent.why} colors={colors} detailMode />}
              <BoardLine value="인수조건" bold colors={colors} detailMode />
              <BoardLine value={parent.acceptance || "미입력"} colors={colors} detailMode />
              <BoardButton label="상위 카드 열기" onPress={() => onOpenCard(parent.id)} colors={colors} detailMode />
            </View>
          )}
        </View>
      )}

      {!task.parent_id && !frozen && (
        <NewCardForm
          projects={projects.length ? projects : [{ id: task.project_id, title: task.project_id, cwd: null, work_paths: [] }]}
          initialProjectId={task.project_id}
          parentId={task.id}
          busy={busy}
          colors={colors}
          styles={styles}
          detailMode
          call={call}
          act={act}
          onCreated={(newId) => onOpenCard(newId)}
        />
      )}

      <View style={{ gap: 12 }}>
        {!desktop && (
          <DecisionPanel
            task={task}
            questions={questions}
            questionError={questionError}
            sections={sections}
            onToggleSection={onToggleSection}
            inbox={inbox}
            colors={colors}
            styles={styles}
            navigation={navigation}
            openQuestion={openQuestion}
            onSaved={onResetRevision}
            onClearError={onClearError}
            onNotice={onNotice}
          />
        )}
        <FlowPanel
          key={task.id}
          task={task}
          state={stateOf(task)}
          colors={colors}
          section={styles.detailCard}
          heading={(label) => <Text accessibilityRole="header" style={styles.sectionTitle}>{label}</Text>}
          line={(value, bold = false) => <BoardLine value={value} bold={bold} colors={colors} detailMode />}
          button={(label, fn, options) => (
            <BoardButton label={label} onPress={fn} colors={colors} detailMode disabled={options?.disabled ?? busy} tone={options?.tone} />
          )}
          field={(label, value, onChange) => (
            <BoardField label={label} value={value} onChange={onChange} colors={colors} styles={styles} detailMode />
          )}
          act={act}
          call={(op, args) => call({ op, args })}
        />
        {!bodyFolded && editor}
        {!desktop && task.children.length > 0 && (
          <View style={styles.contextPanel}>
            <Text accessibilityRole="header" style={styles.sectionTitle}>하위 카드</Text>
            {task.children.filter((ch) => ch.status !== "done").map((ch) => (
              <ChildCardButton
                key={ch.id}
                child={ch}
                currentTid={task.id}
                busy={busy}
                colors={colors}
                styles={styles}
                onOpenCard={onOpenCard}
                sessionButton={sessionButton}
              />
            ))}
            {completedChildren.length > 0 && (
              <BoardButton
                label={"완료한 하위 카드 " + completedChildren.length + "개 " + (childrenExpanded ? "접기" : "펼치기")}
                onPress={() => onToggleCompleted(task.id)}
                colors={colors}
                detailMode
                expanded={childrenExpanded}
              />
            )}
            {childrenExpanded && completedChildren.map((ch) => (
              <ChildCardButton
                key={ch.id}
                child={ch}
                currentTid={task.id}
                busy={busy}
                colors={colors}
                styles={styles}
                onOpenCard={onOpenCard}
                sessionButton={sessionButton}
              />
            ))}
          </View>
        )}
        {task.status === "todo" && (
          <DependencyEditor
            task={task}
            baseRevision={shownBaseRevision}
            resetEpoch={resetEpoch}
            peers={peers}
            expandedCompleted={expandedCompleted}
            onToggleCompleted={onToggleCompleted}
            busy={busy}
            colors={colors}
            styles={styles}
            call={call}
            act={act}
            onSaved={setBaseRevision}
          />
        )}
        {desktop && !task.parent_id && (task.spec || task.decisions) && (
          <View style={styles.detailCard}>
            <Text accessibilityRole="header" style={styles.sectionTitle}>{names.spec}</Text>
            <BoardLine value={task.spec || "—"} colors={colors} detailMode />
            <Text accessibilityRole="header" style={styles.sectionTitle}>{names.decisions}</Text>
            <BoardLine value={task.decisions || "—"} colors={colors} detailMode />
          </View>
        )}
        {task.links.length > 0 && (
          <View style={styles.detailCard}>
            <Text accessibilityRole="header" style={styles.sectionTitle}>저장된 자료·파일</Text>
            {task.links.map((url, index) => (
              <ResourceLink key={index} url={url} colors={colors} detailMode reportError={reportError} />
            ))}
          </View>
        )}
        {bodyFolded && editor}
        {task.runs.length > 0 && (
          <BoardButton
            label="이전 방식의 기록"
            onPress={() => onToggleSection("history")}
            colors={colors}
            detailMode
            expanded={Boolean(sections.history)}
          />
        )}
        {sections.history && task.runs.map((r) => (
          <View key={r.id} style={styles.detailCard}>
            <Text accessibilityRole="header" style={styles.sectionTitle}>
              {(runMode[r.mode] ?? r.mode) + " · " + (runState[r.state] ?? "종료")}
            </Text>
            <Text selectable style={styles.metadata}>{new Date(r.created_at).toLocaleString("ko-KR")}</Text>
            {[r.result, r.evidence, r.review_note].filter(Boolean).map((v, i) => (
              <View key={i}><BoardLine value={v!} colors={colors} detailMode /></View>
            ))}
            {r.links.map((url, index) => (
              <ResourceLink key={index} url={url} colors={colors} detailMode reportError={reportError} />
            ))}
            {r.agent_id && (
              <BoardButton label="담당 대화 열기" onPress={() => openChat(r.agent_id!)} colors={colors} detailMode />
            )}
          </View>
        ))}
        {sections.history && task.completion && (
          <View style={styles.detailCard}>
            <Text accessibilityRole="header" style={styles.sectionTitle}>완료 확인 기록</Text>
            {task.completion.completed_at && (
              <BoardLine value={new Date(task.completion.completed_at).toLocaleString("ko-KR")} colors={colors} detailMode />
            )}
            {task.completion.pr_urls.map((url, index) => (
              <ResourceLink key={index} url={url} colors={colors} detailMode reportError={reportError} />
            ))}
            {task.completion.proof !== null && (
              <BoardLine value={JSON.stringify(task.completion.proof, null, 2)} colors={colors} detailMode />
            )}
          </View>
        )}
        <DeleteControl
          kind="카드"
          item={task}
          confirmDelete={confirmDelete}
          onConfirmOpen={setConfirmDelete}
          onCancel={() => setConfirmDelete("")}
          onRemove={() =>
            void act(async () => {
              await call({ op: "task.delete", args: { id: task.id, expected_revision: shownBaseRevision } });
              onDeleted(task.parent_id ?? "");
            }, "카드를 삭제했습니다.")
          }
          busy={busy}
          colors={colors}
          styles={styles}
          detailMode
        />
      </View>
    </>
  );
}
