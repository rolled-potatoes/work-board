import { useSyncExternalStore, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { rpc, userDecision } from "../shared/board";
import { isPendingQuestion, type Inbox } from "../shared/decision-inbox";
import { Permissions } from "./permissions";

type Decision = typeof userDecision._output;
type Colors = PluginScreenProps["theme"]["colors"];
const deliveryText = {
  local: "답변 저장됨",
  queued: "답변 저장됨 · 전달 대기",
  failed: "답변 저장됨 · 전달 실패",
  delivered: "기존 PO 대화에 전달됨",
};

function Question({ item, colors, save }: {
  item: Decision;
  colors: Colors;
  save: (op: "decision.answer" | "decision.retry", args: Record<string, string>) => Promise<void>;
}) {
  const [choice, select] = useState("");
  const [input, setInput] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const border = { borderWidth: 1, borderColor: colors.border, borderRadius: 8 };
  const label = (value: string, bold = false) => (
    <Text selectable style={{ color: colors.foreground, fontWeight: bold ? "700" : "400" }}>{value}</Text>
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

  function button(title: string, onPress: () => void, disabled: boolean) {
    return (
      <Pressable accessibilityRole="button" disabled={disabled} onPress={onPress}
        style={{ ...border, padding: 8, alignSelf: "flex-start", opacity: disabled ? 0.5 : 1 }}>
        {label(title, true)}
      </Pressable>
    );
  }

  return (
    <View style={{ ...border, backgroundColor: colors.surface0, padding: 14, gap: 8 }}>
      {label(item.context.project_title + " / " + item.context.task_title)}
      {label(item.question, true)}
      {label("영향받는 작업", true)}
      {label(item.context.review_summary ?? item.impact)}
      {label("제안", true)}
      {item.options.map((option) => item.answer !== null ? (
        <View key={option}>{label(option)}</View>
      ) : (
        <Pressable key={option} accessibilityRole="radio" accessibilityState={{ checked: choice === option }}
          disabled={busy} onPress={() => { select(option); setInput(""); }}
          style={{ ...border, borderColor: choice === option ? colors.foreground : colors.border, padding: 8 }}>
          {label((choice === option ? "● " : "○ ") + option)}
        </Pressable>
      ))}
      {label("권장안과 이유", true)}
      {label(item.recommendation)}
      {item.context.superseded_by ? label("새 결정 요청으로 교체됨") : item.delivery ? (
        <>
          {label("내 답변", true)}
          {label(item.answer ?? "")}
          {item.context.reason && label(item.context.reason)}
          {label(deliveryText[item.delivery])}
          {item.delivery_error && label(item.delivery_error)}
          {item.delivery === "failed" && button("다시 전달", () => void submit("decision.retry"), busy)}
        </>
      ) : (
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
            {group.map((item) => <Question key={item.id} item={item} colors={colors} save={save} />)}
          </View>
        );
      })}
    </ScrollView>
  );
}
