import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { stages, waitingStages, workingStages } from "../shared/board";
import { countsStatus, type CountsStore } from "../shared/board-counts";
import { labelDecisionRow } from "./web";

type Stage = (typeof waitingStages)[number];

// Below this width the four waiting cells wrap into two rows of two.
const wideRowWidth = 300;
let focusRequests = 0;

export function BoardCounts({ currentScreen, openScreen, theme, store }: PluginSidebarItemProps & { store: CountsStore }) {
  const c = theme.colors;
  const [width, setWidth] = useState(0);
  const { counts, stale, loading } = countsStatus(useSyncExternalStore(store.subscribe, store.snapshot));
  const wrap = width > 0 && width < wideRowWidth;
  const totalText = counts ? String(counts.total) : loading ? "확인 중" : "–";
  const description = counts ? `전체 ${counts.total}개` : loading ? "개수 확인 중" : "개수를 불러오지 못함";
  const totalRef = useRef<View>(null);
  useLayoutEffect(() => labelDecisionRow(totalRef.current, description), [description]);
  // The board opens as an unfiltered view of this stage. `n` makes a repeated press a new request.
  const open = (stage: Stage) => openScreen({ screenId: "board", params: { stage, n: String(++focusRequests) } });
  const valueText = (stage: Stage | (typeof workingStages)[number]) =>
    counts ? String(counts.stages[stage]) : loading ? "…" : "–";
  const board = currentScreen?.screenId === "board";
  return (
    <View onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}>
      <SidebarRow
        icon="Columns3"
        label="작업 보드"
        active={board}
        onPress={() => openScreen({ screenId: "board" })}
        trailing={
          <View ref={totalRef}>
            <Text
              accessibilityLabel={description}
              style={{ maxWidth: width ? width * 0.4 : undefined, textAlign: "right", fontSize: 12, color: c.foregroundMuted }}
            >
              {"전체 " + totalText}
            </Text>
          </View>
        }
      />
      <View accessibilityRole="summary" accessibilityLabel="작업 보드 상태별 개수"
        style={{ paddingHorizontal: 8, paddingBottom: 6, gap: 6 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
          {waitingStages.map((stage) => (
            <Pressable key={stage} accessibilityRole="button"
              accessibilityLabel={`${stages[stage]} ${counts ? counts.stages[stage] + "개" : loading ? "확인 중" : "개수 없음"}`}
              onPress={() => open(stage)}
              style={({ pressed }) => ({
                flexGrow: 1, flexShrink: 1, flexBasis: wrap ? "45%" : "22%", minWidth: 0,
                paddingVertical: 6, paddingHorizontal: 6, gap: 2, borderRadius: 6, borderWidth: 1,
                borderColor: c.border, backgroundColor: pressed ? c.surface2 : c.surface0,
              })}
            >
              <Text style={{ color: c.foreground, fontSize: 18, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
                {valueText(stage)}
              </Text>
              <Text style={{ color: c.foregroundMuted, fontSize: 11, lineHeight: 14 }}>{stages[stage]}</Text>
            </Pressable>
          ))}
        </View>
        <Text style={{ color: c.foregroundMuted, fontSize: 11, lineHeight: 15, paddingHorizontal: 2 }}>
          {workingStages.map((stage) => `${stages[stage]} ${valueText(stage)}`).join(" · ")}
        </Text>
        {stale && (
          <Text accessibilityRole="alert" style={{ color: c.statusWarning, fontSize: 11, lineHeight: 15, paddingHorizontal: 2 }}>
            갱신 지연
          </Text>
        )}
      </View>
    </View>
  );
}
