import { useEffect, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { getPaseoClient, type PluginScreenProps } from "@getpaseo/plugin/client";
import type { Card, Detail } from "../shared/board";
import { decisionDestination, isPendingQuestion } from "../shared/decision-inbox";
import { ago, flowAlerts, sessionState, type SessionState } from "../shared/flow";

type Colors = PluginScreenProps["theme"]["colors"];
const stateText: Record<SessionState, string> = {
  working: "작업 중", idle: "쉬는 중", error: "오류", ended: "보관됨", unknown: "상태 확인 안 됨",
};

/** Reads each open main session from its own host. One failed read leaves the others usable. */
export function useSessionStates(cards: Card[], enabled = true) {
  const [states, setStates] = useState<Record<string, SessionState>>({});
  const urls = [...new Set(cards.filter((card) => card.status !== "done" && card.flow?.session)
    .map((card) => card.flow!.session!.chat_url))].sort().join("\n");
  useEffect(() => {
    if (!enabled || !urls) return;
    let alive = true, timer: ReturnType<typeof setTimeout>;
    async function read() {
      const entries = await Promise.all(urls.split("\n").map(async (url) => {
        const target = decisionDestination(url);
        if (!target) return [url, "unknown"] as const;
        let limit: ReturnType<typeof setTimeout> | undefined;
        try {
          // A host that never replies must not stop the other cards from updating.
          const snapshot = await Promise.race([
            getPaseoClient(target.serverId).agents.ref(target.agentId).refresh(),
            new Promise<null>((resolve) => { limit = setTimeout(() => resolve(null), 8_000); }),
          ]);
          return [url, sessionState(snapshot?.agent)] as const;
        } catch {
          return [url, "unknown"] as const;
        } finally {
          clearTimeout(limit);
        }
      }));
      if (!alive) return;
      setStates(Object.fromEntries(entries));
      timer = setTimeout(read, 15_000);
    }
    void read();
    return () => { alive = false; clearTimeout(timer); };
  }, [urls, enabled]);
  return states;
}

function Alerts({ task, state, colors }: { task: Card; state?: SessionState; colors: Colors }) {
  if (!task.flow) return null;
  return <>{flowAlerts(task.flow, task.status, state, Date.now()).map((alert) => (
    <Text key={alert} style={{ color: colors.statusWarning, fontSize: 12, lineHeight: 17, fontWeight: "700" }}>
      {"⚠ " + alert}
    </Text>
  ))}</>;
}

export function FlowSummary({ task, state, colors }: { task: Card; state?: SessionState; colors: Colors }) {
  const flow = task.flow;
  if (!flow) return null;
  const muted = { color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 } as const;
  return <View style={{ gap: 3 }}>
    {flow.hold && <Text style={{ ...muted, color: colors.foreground, fontWeight: "700" }}>
      {"보류" + (flow.hold.reason ? " · " + flow.hold.reason : "")}
    </Text>}
    {flow.report ? <>
      <Text style={{ ...muted, color: colors.foreground }}>{flow.report.playbook + " · " + flow.report.step}</Text>
      {task.status !== "done" && <Text numberOfLines={2} style={muted}>{"다음 · " + flow.report.next}</Text>}
      <Text style={muted}>{"보고 " + ago(flow.report.created_at, Date.now())}</Text>
    </> : <Text style={muted}>아직 보고가 없습니다</Text>}
    <Alerts task={task} state={state} colors={colors} />
  </View>;
}

const time = (value: string) => new Date(value).toLocaleString("ko-KR", { dateStyle: "short", timeStyle: "short" });

export function FlowPanel({ task, state, colors, heading, line, button, field, section, act, call, openQuestion }: {
  task: Detail;
  state?: SessionState;
  colors: Colors;
  heading: (label: string) => ReactNode;
  line: (value: string, bold?: boolean) => ReactNode;
  button: (label: string, press: () => void, options?: { tone?: "primary" | "danger"; disabled?: boolean }) => ReactNode;
  field: (label: string, value: string, change: (value: string) => void) => ReactNode;
  section: object;
  act: (work: () => Promise<void>, success?: string) => Promise<void>;
  call: (op: "task.hold" | "task.resume" | "task.finish", args: Record<string, string>) => Promise<unknown>;
  openQuestion?: (id: string) => void;
}) {
  const [reason, setReason] = useState("");
  const [asking, setAsking] = useState<"hold" | "finish" | null>(null);
  const [all, setAll] = useState(false);
  const flow = task.flow;
  const run = (op: Parameters<typeof call>[0], args: Record<string, string>, success: string) =>
    void act(async () => { await call(op, args); setReason(""); setAsking(null); }, success);
  const row = { flexDirection: "row", flexWrap: "wrap", gap: 6 } as const;
  const reports = all ? flow?.reports ?? [] : flow?.reports.slice(0, 3) ?? [];
  const earlier = flow?.sessions.filter((item) => item.ended_at) ?? [];
  const waiting = task.questions.filter(isPendingQuestion);
  const waitingAnswers = waiting.length;
  const waitingChildren = task.children.filter((child) => child.status !== "done").length;
  return <>
    <View style={section}>
      {heading("진행 상황")}
      {task.status === "done" && earlier[0] && line("사용자가 " + time(earlier[0].ended_at!) + "에 완료했습니다.")}
      {!flow && task.status !== "done" && line("아직 맡은 세션이 없습니다. 비서에게 맡기거나 세션에서 이 카드를 맡으세요. 직접 끝낸 일이면 완료할 수 있습니다.")}
      {flow?.session && line("메인 세션 · " + stateText[state ?? "unknown"] + " · " + time(flow.session.started_at) + " 시작")}
      <Alerts task={task} state={state} colors={colors} />
      {flow?.delivery_error && line(flow.delivery_error + "\n내 결정에서 다시 전달하거나 새 세션으로 교체하세요. 답변은 보존되어 있습니다.")}
      {waitingAnswers > 0 && line("내 결정에서 세션의 질문에 답하세요.", true)}
      {waitingAnswers > 0 && openQuestion && button(`질문 ${waitingAnswers}건에 답하기`, () => openQuestion(waiting[0].id), { tone: "primary" })}
      {flow?.hold && line("보류 · " + time(flow.hold.held_at) + (flow.hold.reason ? " · " + flow.hold.reason : ""), true)}
      {task.status !== "done" && (flow?.hold
        ? <View style={row}>{button("재개", () => run("task.resume", { id: task.id }, "재개했습니다."), { tone: "primary" })}</View>
        : asking === "hold" ? <>
          {field("보류 이유 (선택)", reason, setReason)}
          {line("보류는 세션에 자동으로 전달되지 않습니다. 작업을 바로 멈추려면 메인 세션에 알려 주세요.")}
          <View style={row}>
            {button("보류하기", () => run("task.hold", { id: task.id, ...(reason.trim() ? { reason } : {}) }, "보류했습니다."), { tone: "primary" })}
            {button("취소", () => setAsking(null))}
          </View>
        </> : asking === "finish" ? <>
          {line("결과를 확인했나요? 완료하면 카드를 더 이상 바꿀 수 없습니다.")}
          {waitingAnswers > 0 && line(`답하지 않은 질문 ${waitingAnswers}건은 세션에 보내지 않고 닫습니다.`)}
          <View style={row}>
            {button("확인했고 완료합니다", () => run("task.finish", { id: task.id }, "완료했습니다."), { tone: "primary" })}
            {button("취소", () => setAsking(null))}
          </View>
        </> : <View style={row}>
          {flow?.session && button("보류", () => setAsking("hold"))}
          {button("완료", () => setAsking("finish"), { disabled: waitingChildren > 0 })}
        </View>)}
    </View>
    {flow && <View style={section}>
      {heading("리포트")}
      {!reports.length && line("아직 보고가 없습니다.")}
      {reports.map((item) => <View key={item.id} style={{ gap: 3, borderTopWidth: 1, borderColor: colors.border, paddingTop: 8 }}>
        {line(item.playbook + " · " + item.step, true)}
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{time(item.created_at)}</Text>
        {line("한 일 · " + item.done)}
        {!!item.evidence && line("근거 · " + item.evidence)}
        {!!item.remaining && line("남은 문제 · " + item.remaining)}
        {line("다음 · " + item.next)}
      </View>)}
      {flow.reports.length > 3 && button(all ? "최근 리포트만 보기" : `이전 리포트 ${flow.reports.length - 3}개 보기`, () => setAll(!all))}
    </View>}
    {earlier.length > 0 && <View style={section}>
      {heading("이전 메인 세션")}
      {earlier.map((item) => <View key={item.chat_url + item.started_at}>
        {line(time(item.started_at) + " ~ " + time(item.ended_at!) + "\n" + item.chat_url)}
      </View>)}
    </View>}
  </>;
}
