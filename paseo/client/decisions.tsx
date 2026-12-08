import { useSyncExternalStore, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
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

  function button(title: string, onPress: () => void, disabled = false, disclosure?: boolean) {
    return (
      <Pressable accessibilityRole="button" accessibilityState={{ disabled, expanded: disclosure }} aria-expanded={disclosure}
        disabled={disabled} onPress={onPress}
        style={{ ...border, padding: 8, alignSelf: "flex-start", opacity: disabled ? 0.5 : 1 }}>
        {label(title, true)}
      </Pressable>
    );
  }

  return (
    <View style={{ ...border, backgroundColor: colors.surface0, padding: 14, gap: 8 }}>
      {label(item.context.project_title + " / " + item.context.task_title)}
      {label(item.question, true)}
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
      {pending && label("답변 대기")}
      {pending && item.options.map((option) => (
        <Pressable key={option} accessibilityRole="radio" accessibilityState={{ checked: choice === option }}
          disabled={busy} onPress={() => { select(option); setInput(""); }}
          style={{ ...border, borderColor: choice === option ? colors.foreground : colors.border, padding: 8 }}>
          {label((choice === option ? "● " : "○ ") + option)}
        </Pressable>
      ))}
      {replacement && label("새 결정 요청으로 교체됨")}
      {item.answer !== null && <>
        {label("내 답변", true)}
        {label(item.answer)}
        {savedReason && label(savedReason)}
        {item.delivery && label(deliveryText[item.delivery])}
        {item.delivery_error && label(item.delivery_error)}
        {!replacement && item.delivery === "failed" && button("다시 전달", () => void submit("decision.retry"), busy)}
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
          {button("답변 제출", () => void submit("decision.answer", choice ? { choice, ...(reason.trim() ? { reason } : {}) } : { answer: input }),
            busy || (!choice && !input.trim()))}
        </>
      )}
      {!!error && <Text accessibilityRole="alert" style={{ color: colors.foreground }}>{error}</Text>}
    </View>
  );
}

export function Decisions({ theme, host, navigation, inbox }: PluginScreenProps & { inbox: Inbox }) {
  const call = useRpc(rpc);
  const { questions, questionError: error, permissions, permissionError } = useSyncExternalStore(inbox.subscribe, inbox.snapshot);
  const items = questions ?? [];
  const colors = theme.colors;

  async function save(op: "decision.answer" | "decision.retry", args: Record<string, string>) {
    inbox.applyQuestion(userDecision.parse(await call({ op, args })));
    await inbox.refresh();
  }

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.surface0 }} contentContainerStyle={{ padding: 16, gap: 12 }}>
      <Permissions key={host.id} theme={theme} host={host} navigation={navigation}
        pending={permissions} error={permissionError} inbox={inbox} />
      {!!error && <Text accessibilityRole="alert" style={{ color: colors.foreground }}>{error}</Text>}
      {!questions && !error && <Text style={{ color: colors.foreground }}>질문을 불러오는 중…</Text>}
      {questions && items.length === 0 && <Text style={{ color: colors.foreground }}>등록된 결정 질문이 없습니다.</Text>}
      {[false, true].map((answered) => {
        const group = items.filter(item => isPendingQuestion(item) === !answered);
        return group.length > 0 && (
          <View key={String(answered)} style={{ gap: 12 }}>
            <Text accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "700", fontSize: 18 }}>
              {answered ? "내가 답변한 질문" : "내 결정이 필요한 질문"}
            </Text>
            {group.map((item) => <Question key={item.id} item={item} colors={colors} navigation={navigation} save={save} />)}
          </View>
        );
      })}
    </ScrollView>
  );
}
