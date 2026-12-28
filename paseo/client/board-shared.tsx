import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, View, type PressableProps, type ScrollView as NativeScrollView, type ScrollViewProps } from "react-native";
import { copyText, ExternalLink, ScrollView } from "@getpaseo/plugin/client/ui";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { stages, type Card } from "../shared/board";
import { Text, TextInput } from "./font-size";
import { focusBoardControl } from "./web";

export type BoardColors = PluginScreenProps["theme"]["colors"];
export type Stage = Card["status"];
export const stageOrder = Object.keys(stages) as Stage[];
export const cardWidth = 340;
export const periods = { "24h": "24시간", "7d": "7일", all: "전체" } as const;
export type Period = keyof typeof periods;
export const lanePadding = 9;
export const laneBorder = 1;
export const laneWidth = cardWidth + 2 * (lanePadding + laneBorder);
export const laneGap = 10;
export const closedLaneWidth = 158;

export const names = {
  title: "카드 제목",
  instruction: "실행 지시",
  acceptance: "인수조건",
  why: "왜 하는가",
  what: "무엇을 만드는가",
  spec: "명세",
  decisions: "결정과 이유",
  links: "자료·파일 링크 (한 줄에 하나)",
};

export const blank = {
  title: "",
  instruction: "",
  acceptance: "",
  grade: "" as Card["grade"],
  why: "",
  what: "",
  spec: "",
  decisions: "",
  links: "",
};

export const runMode: Record<string, string> = {
  plan: "기획",
  delegate: "개별 위임",
  batch: "일괄 위임",
  manual: "직접 수행",
  aggregate: "결과 취합",
};

export const runState: Record<string, string> = {
  accepted: "검증 완료",
  rejected: "반려",
  working: "마무리되지 않음",
};

export const split = (str: string) =>
  str
    .split("\n")
    .map((v) => v.trim())
    .filter(Boolean);

export const gradeLabel = (grade: Card["grade"]) => "작업 등급 · " + (grade || "미지정");

export type Visit = {
  id: string;
  x: number;
  y: number;
  contextY: number;
  sections?: Record<string, boolean>;
  cardFocus?: string;
  focusStage?: Stage;
};

export const visit = (id: string): Visit => ({ id, x: 0, y: 0, contextY: 0 });

export type BoardReturn = {
  stage: Stage;
  archived: boolean;
  pid: string;
  page: Visit;
  trail: Visit[];
  focus: string;
  focusStage: Stage | null;
  from: string;
};

export function laneOffset(key: Stage, collapsed: Stage[]) {
  let x = 0;
  for (const stage of stageOrder) {
    if (stage === key) break;
    x += (collapsed.includes(stage) ? closedLaneWidth : laneWidth) + laneGap;
  }
  return x;
}

export function createBoardStyles(c: BoardColors, compact: boolean) {
  const row = { flexDirection: "row", flexWrap: "wrap", gap: 6 } as const;
  const box = {
    padding: 12,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: 8,
    gap: 8,
  };
  const detailCard = { ...box, minWidth: 0, backgroundColor: c.surface0, padding: compact ? 12 : 16, gap: 12 } as const;
  const panelSurface = { borderWidth: 1, borderColor: c.border, borderRadius: 8, backgroundColor: c.surface1 };
  const contextPanel = { ...panelSurface, minWidth: 0, padding: 12, gap: 10 };
  const sectionTitle = { color: c.foreground, fontSize: 15, lineHeight: 21, fontWeight: "700" } as const;
  const fieldLabel = { color: c.foregroundMuted, fontSize: 12, lineHeight: 17, fontWeight: "600" } as const;
  const metadata = { color: c.foregroundMuted, fontSize: 12 };
  const pill = { backgroundColor: c.surface2, paddingHorizontal: 7, paddingVertical: 3, borderRadius: 5 };
  const stageColor: Record<Stage, string> = {
    todo: c.foregroundMuted,
    running: c.accent,
    awaiting: c.statusWarning,
    done: c.statusSuccess,
  };
  return { row, box, detailCard, panelSurface, contextPanel, sectionTitle, fieldLabel, metadata, pill, stageColor };
}

export type BoardStyles = ReturnType<typeof createBoardStyles>;

export function ReadingScroll({ page, context = false, ...props }: ScrollViewProps & { page: Visit; context?: boolean }) {
  const scroll = useRef<NativeScrollView>(null);
  const position = context ? "contextY" : "y";
  const measured = useRef(false);
  const [viewport, setViewport] = useState(0);
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    if (!viewport || !height) return;
    const y = Math.min(Math.max(0, page[position]), Math.max(0, height - viewport));
    page[position] = y;
    measured.current = true;
    scroll.current?.scrollTo({ y, animated: false });
  }, [page, position, viewport, height]);
  return (
    <ScrollView
      {...props}
      ref={scroll}
      scrollEventThrottle={16}
      onLayout={({ nativeEvent }) => setViewport(nativeEvent.layout.height)}
      onContentSizeChange={(_, nextHeight) => setHeight(nextHeight)}
      onScroll={({ nativeEvent }) => { if (measured.current) page[position] = nativeEvent.contentOffset.y; }}
    />
  );
}

export function KanbanScroll({ page, children }: { page: Visit; children: ReactNode }) {
  const scroll = useRef<NativeScrollView>(null);
  const measuredPage = useRef<Visit>(null);
  const [viewportWidth, setViewportWidth] = useState(0);
  const [contentWidth, setContentWidth] = useState(0);
  useLayoutEffect(() => {
    if (!viewportWidth || !contentWidth) return;
    page.x = Math.min(Math.max(0, page.x), Math.max(0, contentWidth - viewportWidth));
    measuredPage.current = page;
    scroll.current?.scrollTo({ x: page.x, animated: false });
  }, [page, viewportWidth, contentWidth]);
  return (
    <ScrollView
      ref={scroll}
      horizontal
      style={{ width: "100%" }}
      scrollEventThrottle={16}
      onLayout={({ nativeEvent }) => setViewportWidth(nativeEvent.layout.width)}
      onContentSizeChange={setContentWidth}
      onScroll={({ nativeEvent }) => {
        if (measuredPage.current === page) page.x = nativeEvent.contentOffset.x;
      }}
      contentContainerStyle={{ flexDirection: "row", alignItems: "flex-start", gap: laneGap }}
    >
      {children}
    </ScrollView>
  );
}

export function DetailPressable({ focusColor, restoreFocus, style, ...props }: PressableProps & {
  focusColor?: string;
  restoreFocus?: () => void;
}) {
  const control = useRef<View>(null);
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!restoreFocus) return;
    focusBoardControl(control.current);
    restoreFocus();
  }, [restoreFocus]);
  return (
    <Pressable
      {...props}
      ref={control}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={(state) => [
        typeof style === "function" ? style(state) : style,
        focused && !props.disabled && { outlineColor: focusColor, outlineStyle: "solid", outlineWidth: 2, outlineOffset: 2 },
      ]}
    />
  );
}

export function BoardButton({
  label,
  onPress,
  colors,
  detailMode,
  expanded,
  disabled,
  tone = "secondary",
  maxLines,
}: {
  label: string;
  onPress: () => void;
  colors: BoardColors;
  detailMode: boolean;
  expanded?: boolean;
  disabled?: boolean;
  tone?: "secondary" | "primary" | "danger";
  maxLines?: number;
}) {
  const primary = tone === "primary";
  const danger = tone === "danger";
  const detailColor = primary && !disabled ? colors.accentForeground : disabled ? colors.foregroundMuted : danger ? colors.statusDanger : colors.foreground;
  const Control = detailMode ? DetailPressable : Pressable;
  return (
    <Control
      {...(detailMode ? { focusColor: colors.accent } : {})}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, expanded }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        alignSelf: "flex-start",
        paddingVertical: detailMode ? 8 : 6,
        paddingHorizontal: 10,
        borderWidth: 1,
        borderColor: detailMode && !disabled ? (primary ? colors.accent : danger ? colors.statusDanger : colors.border) : colors.border,
        borderRadius: 6,
        ...(detailMode ? {
          maxWidth: "100%",
          minHeight: 36,
          justifyContent: "center",
          backgroundColor: primary && !disabled ? colors.accent : pressed ? colors.surface2 : colors.surface0,
          opacity: pressed && primary ? 0.84 : 1,
        } : {}),
      })}
    >
      <Text
        numberOfLines={maxLines}
        style={detailMode
          ? { color: detailColor, fontSize: 13, lineHeight: 18, fontWeight: primary ? "700" : "500" }
          : { color: colors.foreground }}
      >
        {label}
      </Text>
    </Control>
  );
}

export function BoardLine({ value, bold = false, colors, detailMode }: {
  value: string;
  bold?: boolean;
  colors: BoardColors;
  detailMode: boolean;
}) {
  return (
    <Text
      selectable
      style={{
        color: colors.foreground,
        fontWeight: bold ? "700" : "400",
        ...(detailMode ? { fontSize: 14, lineHeight: 21, flexShrink: 1 } : {}),
      }}
    >
      {value}
    </Text>
  );
}

export function BoardField({
  label,
  value,
  onChange,
  colors,
  styles,
  detailMode,
  multi = false,
  showLabel = true,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  colors: BoardColors;
  styles: BoardStyles;
  detailMode: boolean;
  multi?: boolean;
  showLabel?: boolean;
}) {
  return (
    <View style={{ gap: detailMode ? 6 : 3, minWidth: 0 }}>
      {showLabel && (detailMode
        ? <Text style={styles.fieldLabel}>{label}</Text>
        : <BoardLine value={label} colors={colors} detailMode={detailMode} />)}
      <TextInput
        accessibilityLabel={label}
        value={value}
        onChangeText={onChange}
        multiline={multi}
        style={{
          color: colors.foreground,
          borderWidth: 1,
          borderColor: colors.border,
          borderRadius: 5,
          padding: 7,
          minHeight: multi ? (detailMode ? 68 : 52) : 36,
          ...(detailMode ? {
            backgroundColor: colors.surface0,
            fontSize: 14,
            lineHeight: 20,
            padding: 9,
            textAlignVertical: multi ? "top" : "center",
          } : {}),
        }}
      />
    </View>
  );
}

export function StatusBadge({ status, styles }: { status: Stage; styles: BoardStyles }) {
  return (
    <View style={{ ...styles.pill, flexDirection: "row", alignItems: "center", gap: 5 }}>
      <View accessible={false} style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: styles.stageColor[status] }} />
      <Text style={styles.metadata}>{stages[status]}</Text>
    </View>
  );
}

export function ResourceLink({ url, colors, detailMode, reportError }: {
  url: string;
  colors: BoardColors;
  detailMode: boolean;
  reportError: (reason: unknown) => void;
}) {
  if (/^https?:\/\//i.test(url)) {
    return (
      <View style={{ minWidth: 0, alignSelf: "stretch" }}>
        <ExternalLink href={url} accessibilityLabel={url} onError={reportError}>
          {url}
        </ExternalLink>
      </View>
    );
  }
  return (
    <View>
      <BoardLine value={url} colors={colors} detailMode={detailMode} />
      <BoardButton
        label="경로 복사"
        onPress={() => void copyText(url).catch(reportError)}
        colors={colors}
        detailMode={detailMode}
      />
    </View>
  );
}

export function DeleteControl({
  kind,
  item,
  confirmDelete,
  onConfirmOpen,
  onCancel,
  onRemove,
  busy,
  colors,
  styles,
  detailMode,
}: {
  kind: "프로젝트" | "카드";
  item: { id: string; title: string; parent_id?: string | null };
  confirmDelete: string;
  onConfirmOpen: (id: string) => void;
  onCancel: () => void;
  onRemove: () => void;
  busy: boolean;
  colors: BoardColors;
  styles: BoardStyles;
  detailMode: boolean;
}) {
  if (confirmDelete !== item.id) {
    return (
      <BoardButton
        label={kind + " 삭제"}
        onPress={() => onConfirmOpen(item.id)}
        colors={colors}
        detailMode={detailMode}
        disabled={busy}
        tone="danger"
      />
    );
  }
  const scope = kind === "프로젝트" ? "프로젝트와 소속 카드" : "카드와 하위 카드";
  return (
    <View style={detailMode ? { ...styles.detailCard, borderColor: colors.statusDanger } : { gap: 6 }}>
      <BoardLine value={"‘" + item.title + "’ " + scope + ", 실행 기록을 삭제할까요?"} colors={colors} detailMode={detailMode} />
      {item.parent_id && (
        <BoardLine
          value="진행 중인 상위 실행이 있으면 종료됩니다. 다른 하위 카드의 담당은 유지됩니다."
          colors={colors}
          detailMode={detailMode}
        />
      )}
      <View style={styles.row}>
        <BoardButton label="삭제 확인" onPress={onRemove} colors={colors} detailMode={detailMode} disabled={busy} tone="danger" />
        <BoardButton label="삭제 취소" onPress={onCancel} colors={colors} detailMode={detailMode} disabled={busy} />
      </View>
    </View>
  );
}
