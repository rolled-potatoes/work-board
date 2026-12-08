import { useLayoutEffect, useSyncExternalStore, useRef, useState } from "react";
import { Pressable, Text, View, type ScrollView as NativeScrollView } from "react-native";
import { getPaseoClient, useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { rpc, userDecision } from "../shared/board";
import { decisionDestination, isPendingQuestion, type Inbox } from "../shared/decision-inbox";
import { Permissions } from "./permissions";

type Decision = typeof userDecision._output;
type Colors = PluginScreenProps["theme"]["colors"];
const deliveryText = {
  local: "답변 저장됨",
  queued: "답변 저장됨 · 전달 대기",
  failed: "답변 저장됨 · 전달 실패",
  delivered: "기존 PO 대화에 전달됨",
};

function Question({ item, colors, navigation, save }: {
  item: Decision;
  colors: Colors;
  navigation: PluginScreenProps["navigation"];
  save: (op: "decision.answer" | "decision.retry", args: Record<string, string>) => Promise<void>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [opening, setOpening] = useState(false);
  const [navigationError, setNavigationError] = useState("");
  const destination = decisionDestination(item.po_chat_url);
  const pending = isPendingQuestion(item);
  const { detail, review_summary: reviewSummary, superseded_by: replacement, reason: savedReason } = item.context;
  const [choice, select] = useState("");
  const [input, setInput] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const border = { borderWidth: 1, borderColor: colors.border, borderRadius: 8 };
  const label = (value: string, bold = false, lines?: number) => (
    <Text selectable numberOfLines={lines} style={{ color: colors.foreground, fontWeight: bold ? "700" : "400" }}>{value}</Text>
  );

  async function submit(op: "decision.answer" | "decision.retry", args: Record<string, string> = {}) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await save(op, { ...args, id: item.id });
    } catch (e) {
      setError(String(e));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  async function openChat() {
    if (!destination || opening) return;
    setOpening(true);
    setNavigationError("");
    try {
      if (typeof navigation?.openAgent !== "function")
        throw new Error("이 화면에서는 PO 대화 이동을 사용할 수 없습니다.");
      const { serverId, agentId } = destination;
      const snapshot = await getPaseoClient(serverId).agents.ref(agentId).refresh();
      if (snapshot?.agent.id !== agentId)
        throw new Error("질문을 올린 PO 대화를 찾을 수 없습니다.");
      await navigation.openAgent(destination);
    } catch (e) {
      setNavigationError("PO 대화 열기 실패 · " + String(e));
    } finally {
      setOpening(false);
    }
  }

  function button(title: string, onPress: () => void, disabled = false, disclosure?: boolean, primary = false) {
    return (
      <Pressable accessibilityRole="button" accessibilityState={{ disabled, expanded: disclosure }} aria-expanded={disclosure}
        disabled={disabled} onPress={onPress}
        style={{ ...border, padding: 8, alignSelf: "flex-start", maxWidth: "100%",
          backgroundColor: primary ? colors.accent : colors.surface1, opacity: disabled ? 0.55 : 1 }}>
        <Text style={{ color: primary ? colors.accentForeground : colors.foreground, fontWeight: "700" }}>{title}</Text>
      </Pressable>
    );
  }

  return (
    <View style={{ ...border, backgroundColor: colors.surface0, padding: 14, gap: 8 }}>
      <Text selectable style={{ color: colors.foregroundMuted, fontSize: 12 }}>
        {item.context.project_title} / {item.context.task_title}
      </Text>
      <Text selectable accessibilityRole="header" style={{ color: colors.foreground, fontSize: 20, fontWeight: "700" }}>
        {item.question}
      </Text>
      {label(reviewSummary ? "검수 결과와 대상" : "영향받는 작업", true)}
      {label(reviewSummary ?? item.impact, false, expanded ? undefined : 3)}
      {label("권고와 이유", true)}
      {label(item.recommendation, false, expanded ? undefined : 3)}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {button(expanded ? "상세 접기" : "상세 보기", () => setExpanded(!expanded), false, expanded)}
        {destination && button(opening ? "PO 대화 확인 중…" : "질문을 올린 PO 대화 열기", () => void openChat(), opening)}
      </View>
      {!!navigationError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{navigationError}</Text>}
      {expanded && (detail || !pending || (reviewSummary && reviewSummary !== item.impact)) && <View style={{ gap: 8, backgroundColor: colors.surface1, borderRadius: 8, padding: 12 }}>
        {reviewSummary && reviewSummary !== item.impact && <>
          {label("등록 당시 영향", true)}
          {label(item.impact)}
        </>}
        {detail && <>
          {label("결정 맥락", true)}
          {label(detail)}
        </>}
        {!pending && <>
          {label("등록된 선택지", true)}
          {item.options.map((option) => <View key={option}>{label(option)}</View>)}
        </>}
      </View>}
      {pending && item.options.map((option) => (
        <Pressable key={option} accessibilityRole="radio" accessibilityState={{ checked: choice === option }}
          aria-checked={choice === option} disabled={busy} onPress={() => { select(option); setInput(""); }}
          style={{ ...border, borderColor: choice === option ? colors.foreground : colors.border, padding: 8 }}>
          {label((choice === option ? "● " : "○ ") + option)}
        </Pressable>
      ))}
      {replacement && label(item.answer === null ? "미응답 · 새 요청으로 교체됨" : "새 요청으로 교체됨")}
      {item.answer !== null && <>
        {label("내 답변", true)}
        {label(item.answer)}
        {savedReason && <>
          {label("결정 사유", true)}
          {label(savedReason)}
        </>}
        {item.delivery && label(deliveryText[item.delivery])}
        {item.delivery_error && label(item.delivery_error)}
        {!replacement && item.delivery === "failed" && button(busy ? "다시 전달하는 중…" : "다시 전달", () => void submit("decision.retry"), busy)}
      </>}
      {pending && (
        <>
          {item.context.review_summary ? <>
            {label("결정 사유 (선택)")}
            <TextInput accessibilityLabel="결정 사유" multiline value={reason} editable={!busy}
              onChangeText={setReason} style={{ ...border, padding: 8, color: colors.foreground }} />
          </> : <>{label("직접 입력")}
          <TextInput accessibilityLabel={item.question + " 직접 입력"} multiline value={input} editable={!busy}
            style={{ ...border, padding: 8, minHeight: 52, color: colors.foreground }}
            onChangeText={(value) => { setInput(value); select(""); }} /></>}
          {button(busy ? "답변 저장 중…" : "답변 제출", () => void submit("decision.answer", choice ? { choice, ...(reason.trim() ? { reason } : {}) } : { answer: input }),
            busy || (!choice && !input.trim()), undefined, true)}
        </>
      )}
      {!!error && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{error}</Text>}
    </View>
  );
}

const tabs = [
  { id: "pending", title: "응답 대기", empty: "응답할 질문이 없습니다" },
  { id: "completed", title: "응답 완료", empty: "응답 완료 이력이 없습니다" },
] as const;
type Tab = typeof tabs[number]["id"];

export function Decisions({ theme, host, navigation, inbox }: PluginScreenProps & { inbox: Inbox }) {
  const call = useRpc(rpc);
  const { questions, questionError, permissions, permissionError } = useSyncExternalStore(inbox.subscribe, inbox.snapshot);
  const colors = theme.colors;
  const [tab, setTab] = useState<Tab>("pending");
  const activeTab = useRef(tab);
  const tabRefs = useRef<Partial<Record<Tab, View | null>>>({});
  const scroll = useRef<NativeScrollView>(null);
  const offsets = useRef({ pending: 0, completed: 0 });
  const restoring = useRef(false);
  const [savedQuestion, setSavedQuestion] = useState<{ id: string; question: string }>();
  const focusPending = useRef(false);

  useLayoutEffect(() => {
    if (!restoring.current) return;
    const frame = requestAnimationFrame(() => {
      scroll.current?.scrollTo({ y: offsets.current[tab], animated: false });
      restoring.current = false;
    });
    return () => cancelAnimationFrame(frame);
  }, [tab]);

  useLayoutEffect(() => {
    if (focusPending.current) {
      focusPending.current = false;
      tabRefs.current.pending?.focus();
    }
  }, [savedQuestion]);

  function selectTab(next: Tab) {
    if (activeTab.current === next) return;
    // The last web scroll event can arrive after the tab press.
    const node = scroll.current?.getScrollableNode();
    if (!restoring.current && typeof node?.scrollTop === "number") {
      offsets.current[activeTab.current] = node.scrollTop;
    }

    activeTab.current = next;
    restoring.current = true;
    setTab(next);
  }

  async function save(op: "decision.answer" | "decision.retry", args: Record<string, string>) {
    if (op === "decision.answer") setSavedQuestion(undefined);
    const saved = userDecision.parse(await call({ op, args }));
    if (op === "decision.answer") {
      focusPending.current = activeTab.current === "pending";
      setSavedQuestion({ id: saved.id, question: saved.question });
    }
    inbox.applyQuestion(saved);
    void inbox.refresh();
  }

  return (
    <View style={{ flex: 1, backgroundColor: colors.surface1 }}>
      <View accessibilityRole="tablist" style={{ flexDirection: "row", gap: 8, padding: 12 }}>
        {tabs.map(({ id, title }) => (
          <Pressable key={id} ref={(node) => { tabRefs.current[id] = node; }}
            nativeID={`decision-tab-${id}`} accessibilityRole="tab" tabIndex={0} accessibilityState={{ selected: tab === id }}
            aria-selected={tab === id} aria-controls={`decision-panel-${id}`} onPress={() => selectTab(id)}
            style={{ flexShrink: 1, paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8,
              borderWidth: 1, borderColor: tab === id ? colors.accent : colors.border,
              backgroundColor: tab === id ? colors.surface2 : colors.surface0 }}>
            <Text style={{ color: colors.foreground, fontWeight: tab === id ? "700" : "400" }}>{title}</Text>
          </Pressable>
        ))}
      </View>
      <Text role="status" aria-live="polite" accessibilityLiveRegion="polite"
        numberOfLines={3}
        style={{ color: colors.foreground, paddingHorizontal: 16, paddingBottom: savedQuestion ? 8 : 0 }}>
        {savedQuestion && <Text key={savedQuestion.id}>답변을 저장했습니다. · {savedQuestion.question}</Text>}
      </Text>
      {!!questionError && <Text accessibilityRole="alert"
        style={{ color: colors.statusDanger, paddingHorizontal: 16, paddingBottom: 8 }}>{questionError}</Text>}
      <ScrollView ref={scroll} style={{ flex: 1 }} contentContainerStyle={{ padding: 16, gap: 12 }}
        scrollEventThrottle={16} onScroll={({ nativeEvent }) => {
          if (!restoring.current) offsets.current[activeTab.current] = nativeEvent.contentOffset.y;
        }}>
        <Permissions theme={theme} host={host} navigation={navigation}
          pending={permissions} error={permissionError} inbox={inbox} />
        {tabs.map(({ id, empty }) => {
          const items = questions?.filter(item => isPendingQuestion(item) === (id === "pending"));
          const visible = tab === id;
          return (
            <View key={id} nativeID={`decision-panel-${id}`} role="tabpanel"
              aria-labelledby={`decision-tab-${id}`} aria-hidden={!visible}
              importantForAccessibility={visible ? "auto" : "no-hide-descendants"}
              style={{ display: visible ? "flex" : "none", gap: 12 }}>
              {!items && !questionError && <Text style={{ color: colors.foreground }}>질문을 불러오는 중…</Text>}
              {items?.length === 0 && <Text style={{ color: colors.foreground }}>{empty}</Text>}
              {items?.map(item => <Question key={item.id} item={item} colors={colors} navigation={navigation} save={save} />)}
            </View>
          );
        })}
      </ScrollView>
    </View>
  );
}
