import { useEffect, useLayoutEffect, useSyncExternalStore, useRef, useState } from "react";
import { Pressable, View, type ScrollView as NativeScrollView } from "react-native";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { rpc, userDecision } from "../shared/board";
import { decisionDestination, isPendingQuestion, type Inbox } from "../shared/decision-inbox";
import { cardScreen, drafts, type ChatCards } from "../shared/chat-cards";
import { Text, TextInput } from "./font-size";
import { Permissions } from "./permissions";
import { openSessionChat } from "./session-chat";

type Decision = typeof userDecision._output;
type Colors = PluginScreenProps["theme"]["colors"];
const deliveryText = {
  local: "답변 저장됨",
  queued: "답변 저장됨 · 전달 대기",
  failed: "답변 저장됨 · 전달 실패",
  delivered: "질문을 올린 대화에 전달됨",
};
const closeReasons = ["채팅에서 답함", "작업 폐기·불필요"];
type Op = "decision.answer" | "decision.retry" | "decision.close";

/** Saves through the shared inbox, so every open view of a question shows the same result. */
export function useSaveQuestion(inbox: Inbox) {
  const call = useRpc(rpc);
  return async (op: Op, args: Record<string, string>) => {
    const saved = userDecision.parse(await call({ op, args }));
    if (op !== "decision.retry") drafts.set(saved.id, { choice: "", input: "" });
    inbox.applyQuestion(saved);
    void inbox.refresh();
    return saved;
  };
}
export const savedMessage = (op: Op) => op === "decision.close" ? "세션에 보내지 않고 닫았습니다." : "답변을 저장했습니다.";

export function Question({ item, colors, navigation, save, link, currentChat, marked }: {
  item: Decision;
  colors: Colors;
  navigation: PluginScreenProps["navigation"];
  save: (op: Op, args: Record<string, string>) => Promise<void>;
  /** Opens the other screen that shows this question. */
  link?: { title: string; open: () => void };
  /** The conversation this question is shown beside. */
  currentChat?: string;
  marked?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [opening, setOpening] = useState(false);
  const [navigationError, setNavigationError] = useState("");
  const destination = decisionDestination(item.po_chat_url);
  const pending = isPendingQuestion(item);
  const { detail, review_summary: reviewSummary, superseded_by: replacement, reason: savedReason, closed } = item.context;
  const { choice, input } = useSyncExternalStore(drafts.subscribe, () => drafts.get(item.id));
  const [closing, setClosing] = useState(false);
  const [closeReason, setCloseReason] = useState("");
  const [chatAnswer, setChatAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const border = { borderWidth: 1, borderColor: colors.border, borderRadius: 8 };
  const label = (value: string, bold = false, lines?: number) => (
    <Text selectable numberOfLines={lines} style={{ color: colors.foreground, fontWeight: bold ? "700" : "400" }}>{value}</Text>
  );

  async function submit(op: Op, args: Record<string, string> = {}) {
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
      await openSessionChat(destination, navigation);
    } catch (e) {
      setNavigationError("대화 열기 실패 · " + String(e));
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
    <View style={{ ...border, ...(marked ? { borderColor: colors.accent } : {}), backgroundColor: colors.surface0, padding: 14, gap: 8 }}>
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
        {link && button(link.title, link.open)}
        {destination && item.po_chat_url !== currentChat && button(opening ? "세션 확인 중…" : "질문을 올린 세션 열기", () => void openChat(), opening)}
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
          aria-checked={choice === option} disabled={busy} onPress={() => drafts.set(item.id, { choice: option, input: "" })}
          style={{ ...border, borderColor: choice === option ? colors.foreground : colors.border, padding: 8 }}>
          {label((choice === option ? "● " : "○ ") + option)}
        </Pressable>
      ))}
      {replacement && label(item.answer === null ? "미응답 · 새 요청으로 교체됨" : "새 요청으로 교체됨")}
      {closed && <>
        {label(item.answer === null ? "답하지 않고 닫음" : "세션에 보내지 않고 닫음", true)}
        {label("닫은 사유 · " + closed.reason)}
        {item.delivered_at && label("닫기 전에 시작한 전송이 세션에 도착했습니다.")}
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{new Date(closed.at).toLocaleString("ko-KR")}</Text>
      </>}
      {item.answer !== null && <>
        {label(closed ? "채팅 등에서 한 답변" : "내 답변", true)}
        {label(item.answer)}
        {savedReason && <>
          {label("결정 사유", true)}
          {label(savedReason)}
        </>}
        {!closed && item.delivery && label(deliveryText[item.delivery])}
        {item.delivery_error && label(item.delivery_error)}
        {!replacement && !closed && (item.delivery === "failed" || item.delivery === "queued") && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {item.delivery === "failed" && button(busy ? "다시 전달하는 중…" : "다시 전달", () => void submit("decision.retry"), busy)}
          {!closing && button("전달하지 않고 닫기", () => setClosing(true), busy)}
        </View>}
      </>}
      {pending && (
        <>
          {label("직접 입력")}
          <TextInput accessibilityLabel={item.question + " 직접 입력"} multiline value={input} editable={!busy}
            style={{ ...border, padding: 8, minHeight: 52, color: colors.foreground }}
            onChangeText={(value) => drafts.set(item.id, { choice: "", input: value })} />
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {button(busy ? "답변 저장 중…" : "답변 제출", () => void submit("decision.answer", choice ? { choice } : { answer: input }),
              busy || (!choice && !input.trim()), undefined, true)}
            {!closing && button("답하지 않고 닫기", () => setClosing(true), busy)}
          </View>
        </>
      )}
      {closing && (pending || (!closed && (item.delivery === "failed" || item.delivery === "queued"))) && (
        <View style={{ gap: 8, backgroundColor: colors.surface1, borderRadius: 8, padding: 12 }}>
          {label(pending ? "세션에 아무것도 보내지 않고 질문을 닫습니다." : "저장한 답변을 세션에 보내지 않고 닫습니다.", true)}
          {label("닫는 사유")}
          <View accessibilityRole="radiogroup" style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {closeReasons.map((value) => (
              <Pressable key={value} accessibilityRole="radio" accessibilityState={{ checked: closeReason === value }}
                aria-checked={closeReason === value} disabled={busy} onPress={() => setCloseReason(value)}
                style={{ ...border, borderColor: closeReason === value ? colors.foreground : colors.border, padding: 8 }}>
                {label((closeReason === value ? "● " : "○ ") + value)}
              </Pressable>
            ))}
          </View>
          <TextInput accessibilityLabel={item.question + " 닫는 사유"} value={closeReason} editable={!busy}
            placeholder="직접 입력" placeholderTextColor={colors.foregroundMuted}
            style={{ ...border, padding: 8, color: colors.foreground }} onChangeText={setCloseReason} />
          {pending && <>
            {label("채팅에서 한 답 (선택 · 기록만 하고 세션에 보내지 않음)")}
            <TextInput accessibilityLabel={item.question + " 채팅에서 한 답"} multiline value={chatAnswer} editable={!busy}
              style={{ ...border, padding: 8, minHeight: 52, color: colors.foreground }} onChangeText={setChatAnswer} />
          </>}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {button(busy ? "닫는 중…" : "세션에 보내지 않고 닫기", () => void submit("decision.close",
              { reason: closeReason, ...(pending && chatAnswer.trim() ? { answer: chatAnswer } : {}) }),
              busy || !closeReason.trim(), undefined, true)}
            {button("취소", () => setClosing(false), busy)}
          </View>
        </View>
      )}
      {!!error && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{error}</Text>}
    </View>
  );
}

const tabs = [
  { id: "pending", title: "응답 대기", empty: "응답할 질문이 없습니다" },
  { id: "completed", title: "응답 완료·닫음", empty: "응답하거나 닫은 질문이 없습니다" },
] as const;
type Tab = typeof tabs[number]["id"];

export function Decisions({ theme, host, navigation, params, openScreen, inbox, chats }: PluginScreenProps & { inbox: Inbox; chats: ChatCards }) {
  const saveQuestion = useSaveQuestion(inbox);
  const cards = useSyncExternalStore(chats.subscribe, chats.snapshot).data;
  const { questions, questionError, permissions, permissionError } = useSyncExternalStore(inbox.subscribe, inbox.snapshot);
  const colors = theme.colors;
  const [tab, setTab] = useState<Tab>("pending");
  const activeTab = useRef(tab);
  const tabRefs = useRef<Partial<Record<Tab, View | null>>>({});
  const scroll = useRef<NativeScrollView>(null);
  const offsets = useRef({ pending: 0, completed: 0 });
  const restoring = useRef(false);
  const [savedQuestion, setSavedQuestion] = useState<{ id: string; question: string; message: string }>();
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

  // A question opened from a card or a conversation: show its tab, then bring it into view once.
  const content = useRef<View>(null);
  const questionRefs = useRef(new Map<string, View>());
  const [target, setTarget] = useState<string>();
  const [marked, setMarked] = useState<string>();
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    setTarget(params.question);
    setMarked(params.question);
    setMissing(false);
  }, [params.question, params.n]);
  useEffect(() => {
    if (!target || !questions) return;
    const item = questions.find(({ id }) => id === target);
    // A question registered a moment ago arrives with the next read.
    setMissing(!item);
    if (!item) return;
    const wanted: Tab = isPendingQuestion(item) ? "pending" : "completed";
    if (tab !== wanted) return selectTab(wanted);
    // Permission requests above the questions settle the layout first.
    if (!permissions && !permissionError) return;
    const frame = requestAnimationFrame(() => requestAnimationFrame(() => {
      const node = questionRefs.current.get(target);
      if (node && content.current) node.measureLayout(content.current, (_x, y) => {
        scroll.current?.scrollTo({ y: Math.max(0, y), animated: false });
      });
      setTarget(undefined);
    }));
    return () => cancelAnimationFrame(frame);
  }, [target, tab, questions, permissions, permissionError]);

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

  async function save(op: Op, args: Record<string, string>) {
    if (op !== "decision.retry") setSavedQuestion(undefined);
    const saved = await saveQuestion(op, args);
    if (op !== "decision.retry") {
      focusPending.current = activeTab.current === "pending";
      setSavedQuestion({ id: saved.id, question: saved.question, message: savedMessage(op) });
    }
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
        {savedQuestion && <Text key={savedQuestion.id}>{savedQuestion.message} · {savedQuestion.question}</Text>}
      </Text>
      {!!questionError && <Text accessibilityRole="alert"
        style={{ color: colors.statusDanger, paddingHorizontal: 16, paddingBottom: 8 }}>{questionError}</Text>}
      {missing && <Text accessibilityRole="alert"
        style={{ color: colors.statusDanger, paddingHorizontal: 16, paddingBottom: 8 }}>열려던 질문을 찾을 수 없습니다. 카드와 함께 삭제됐을 수 있습니다.</Text>}
      <ScrollView ref={scroll} style={{ flex: 1 }} contentContainerStyle={{ padding: 16 }}
        scrollEventThrottle={16} onScroll={({ nativeEvent }) => {
          if (!restoring.current) offsets.current[activeTab.current] = nativeEvent.contentOffset.y;
        }}>
        <View ref={content} style={{ gap: 12 }}>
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
                {items?.map(item => {
                  const card = cards?.find(({ task_id }) => task_id === item.context.task_id);
                  return <View key={item.id} ref={(node) => {
                    if (node) questionRefs.current.set(item.id, node);
                    else questionRefs.current.delete(item.id);
                  }}>
                    <Question item={item} colors={colors} navigation={navigation} save={save} marked={marked === item.id}
                      link={card && typeof openScreen === "function"
                        ? { title: "카드 열기", open: () => openScreen(cardScreen(card.task_id, card.archived)) } : undefined} />
                  </View>;
                })}
              </View>
            );
          })}
        </View>
      </ScrollView>
    </View>
  );
}
