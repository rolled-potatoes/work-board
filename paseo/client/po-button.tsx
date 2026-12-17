import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import type { Card } from "../shared/board";
import { decisionDestination } from "../shared/decision-inbox";
import { openPoChat } from "./po-chat";
import { focusBoardControl } from "./web";

export function PoButton({ task, colors, navigation, restoreFocus, remember }: {
  task: Card;
  colors: PluginScreenProps["theme"]["colors"];
  navigation: PluginScreenProps["navigation"];
  restoreFocus: () => boolean;
  remember: () => (() => void);
}) {
  const button = useRef<View>(null);
  const opening = useRef(false);
  const mounted = useRef(false);
  const [pending, setPending] = useState(false);
  const [focused, setFocused] = useState(false);
  const [error, setError] = useState("");
  const session = task.flow?.session;
  const noun = task.flow ? "메인 세션" : "PO 대화";
  const label = task.flow ? "메인 세션 열기" : "담당 PO 대화 열기";
  const po = session ? { status: "recorded" as const, chat_url: session.chat_url, agent_id: null } : task.assigned_po;
  useEffect(() => {
    mounted.current = true;
    if (restoreFocus()) focusBoardControl(button.current);
    return () => { mounted.current = false; };
  }, []);

  async function open() {
    if (opening.current) return;
    opening.current = true;
    setPending(true);
    setError("");
    try {
      if (po?.status !== "recorded") return;
      const destination = decisionDestination(po.chat_url);
      if (!destination) throw new Error(`저장된 ${noun} 주소 형식이 올바르지 않습니다.`);
      if (po.agent_id && po.agent_id !== destination.agentId)
        throw new Error("저장된 주소와 PO 대화 ID가 일치하지 않습니다.");
      await openPoChat(destination, navigation, () => {
        if (!mounted.current) throw new Error("카드 화면이 바뀌었습니다.");
        return remember();
      });
    } catch (reason) {
      setError(String(reason));
    } finally {
      opening.current = false;
      setPending(false);
    }
  }

  const available = po?.status === "recorded";
  return <View style={{ gap: 4, flexShrink: 1, maxWidth: "100%" }}>
    <Pressable ref={button} accessibilityRole="button" accessibilityLabel={label}
      accessibilityHint={task.title} accessibilityState={{ disabled: !available, busy: pending }}
      disabled={!available} onPress={() => void open()}
      onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
      style={({ pressed }) => ({
        alignSelf: "flex-start", minHeight: 36, justifyContent: "center", paddingHorizontal: 8,
        paddingVertical: 6, backgroundColor: pressed ? colors.surface2 : colors.surface0,
        borderWidth: 1, borderRadius: 6, borderColor: colors.border,
        ...(focused ? { outlineColor: colors.accent, outlineStyle: "solid", outlineWidth: 2, outlineOffset: 1 } : {}),
      })}>
      <Text style={{ fontSize: 13, color: available ? colors.foreground : colors.foregroundMuted }}>
        {pending ? `${noun} 확인 중…` : label}
      </Text>
    </Pressable>
    {!available && <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
      {po?.status === "pending" ? "PO 대화 주소 대기 중" : "담당 PO 대화 미확정"}
    </Text>}
    {!!error && <Text accessibilityRole="alert" accessibilityLiveRegion="polite"
      style={{ fontSize: 12, color: colors.statusDanger }}>{error}</Text>}
  </View>;
}
