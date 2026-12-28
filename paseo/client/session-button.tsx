import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import type { KanbanCard } from "../shared/board";
import { decisionDestination } from "../shared/decision-inbox";
import { Text } from "./font-size";
import { openSessionChat } from "./session-chat";
import { focusBoardControl } from "./web";

export function SessionButton({ task, colors, navigation, restoreFocus, remember }: {
  task: KanbanCard;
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
  const address = task.flow?.session?.chat_url;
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
      const destination = decisionDestination(address);
      if (!destination) throw new Error("저장된 세션 주소 형식이 올바르지 않습니다.");
      await openSessionChat(destination, navigation, () => {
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

  return <View style={{ gap: 4, flexShrink: 1, maxWidth: "100%" }}>
    <Pressable ref={button} accessibilityRole="button" accessibilityLabel="메인 세션 열기"
      accessibilityHint={task.title} accessibilityState={{ busy: pending }} onPress={() => void open()}
      onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
      style={({ pressed }) => ({
        alignSelf: "flex-start", minHeight: 36, justifyContent: "center", paddingHorizontal: 8,
        paddingVertical: 6, backgroundColor: pressed ? colors.surface2 : colors.surface0,
        borderWidth: 1, borderRadius: 6, borderColor: colors.border,
        ...(focused ? { outlineColor: colors.accent, outlineStyle: "solid", outlineWidth: 2, outlineOffset: 1 } : {}),
      })}>
      <Text style={{ fontSize: 13, color: colors.foreground }}>{pending ? "세션 확인 중…" : "메인 세션 열기"}</Text>
    </Pressable>
    {!!error && <Text accessibilityRole="alert" accessibilityLiveRegion="polite"
      style={{ fontSize: 12, color: colors.statusDanger }}>{error}</Text>}
  </View>;
}
