import { useEffect, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { stages, waitingStages, workingStages } from "../shared/board";
import { newRequestId } from "../shared/stage-focus";
import { activeBoards } from "../shared/active-board";
import { countsStatus, type CountsStore } from "../shared/board-counts";

type Stage = (typeof waitingStages)[number];

// Below this width the four waiting cells wrap into two rows of two.
const wideRowWidth = 300;
// Web only: wrap a Korean label at its spaces instead of in the middle of a word.
const keepWords = { wordBreak: "keep-all" } as object;

export function BoardCounts({ currentScreen, openScreen, theme, store, host }: PluginSidebarItemProps & { store: CountsStore }) {
  // Tell the boards which plugin screen is open, so only the visible one polls.
  const { id: hostId } = host;
  const shown = currentScreen?.screenId, shownParams = JSON.stringify(currentScreen?.params ?? {});
  useEffect(() => {
    activeBoards.setScreen(hostId, shown ? { screenId: shown, params: JSON.parse(shownParams) } : null);
  }, [hostId, shown, shownParams]);
  useEffect(() => () => activeBoards.setScreen(hostId, undefined), [hostId]);
  const c = theme.colors;
  const [width, setWidth] = useState(0);
  const { counts, stale, loading } = countsStatus(useSyncExternalStore(store.subscribe, store.snapshot));
  const wrap = width > 0 && width < wideRowWidth;
  const totalText = counts ? String(counts.total) : loading ? "확인 중" : "–";
  // The board opens as an unfiltered view of this stage. `n` is unique across reloads, so a repeated press is always a new request.
  const open = (stage: Stage) => openScreen({ screenId: "board", params: { stage, n: newRequestId() } });
  const valueText = (stage: Stage | (typeof workingStages)[number]) =>
    counts ? String(counts.stages[stage]) : loading ? "…" : "–";
  const board = currentScreen?.screenId === "board";
  return (
    <View onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}>
      <SidebarRow
        icon="Columns3"
        label="작업 보드"
        active={board}
        onPress={() => openScreen({ screenId: "board", params: { home: newRequestId() } })}
      />
      <View role="group" accessibilityLabel="작업 보드 상태별 개수"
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
              <Text style={{ color: c.foregroundMuted, fontSize: 11, lineHeight: 14, ...keepWords }}>{stages[stage]}</Text>
            </Pressable>
          ))}
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", columnGap: 8, paddingHorizontal: 2 }}>
          <Text style={{ color: c.foregroundMuted, fontSize: 11, lineHeight: 15 }}>
            {workingStages.map((stage) => `${stages[stage]} ${valueText(stage)}`).join(" · ")}
          </Text>
          <Text accessibilityLabel={counts ? `전체 ${counts.total}개` : undefined}
            style={{ color: c.foregroundMuted, fontSize: 11, lineHeight: 15, fontVariant: ["tabular-nums"] }}>
            {"전체 " + totalText}
          </Text>
        </View>
        {stale && (
          <Text accessibilityRole="alert" style={{ color: c.statusWarning, fontSize: 11, lineHeight: 15, paddingHorizontal: 2 }}>
            갱신 지연
          </Text>
        )}
      </View>
    </View>
  );
}
