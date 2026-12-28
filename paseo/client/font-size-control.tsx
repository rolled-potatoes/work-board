import { View } from "react-native";
import { useSettings } from "@getpaseo/plugin/client";
import { fontScales, fontSizeSettings } from "../shared/font-size";
import { DetailPressable, type BoardColors } from "./board-shared";
import { Text } from "./font-size";

export function FontSizeControl({ colors }: { colors: BoardColors }) {
  const settings = useSettings(fontSizeSettings);
  const revision = settings.status === "ready" || settings.status === "invalid" ? settings.revision : undefined;
  const current = settings.status === "ready" ? settings.values.scale : undefined;
  const disabled = revision === undefined || settings.saving;
  const failed = settings.status === "error" || !!settings.saveError;
  return (
    <View style={{ gap: 6, maxWidth: "100%" }}>
      <View accessibilityRole="radiogroup" accessibilityLabel="글자 크기"
        style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
        <Text style={{ color: colors.foreground }}>글자 크기</Text>
        {fontScales.map((scale) => {
          const selected = current === scale;
          const percent = Math.round(scale * 100) + "%";
          return (
            <DetailPressable key={scale} focusColor={colors.accent} accessibilityRole="radio"
              accessibilityLabel={"글자 크기 " + percent} accessibilityState={{ checked: selected, disabled }} aria-checked={selected}
              disabled={disabled} onPress={() => { if (!selected && revision !== undefined) void settings.save({ scale }, revision); }}
              style={{ paddingVertical: 6, paddingHorizontal: 10, borderWidth: 1, borderRadius: 6,
                borderColor: selected ? colors.accent : colors.border,
                backgroundColor: selected ? colors.accent : colors.surface0 }}>
              <Text style={{ color: selected ? colors.accentForeground : colors.foreground }}>{percent}</Text>
            </DetailPressable>
          );
        })}
      </View>
      {failed && <>
        <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>글자 크기를 저장하거나 불러오지 못했습니다. 다시 시도하세요.</Text>
        <DetailPressable focusColor={colors.accent} accessibilityRole="button" onPress={() => void settings.reload()}
          style={{ alignSelf: "flex-start", paddingVertical: 6, paddingHorizontal: 10, borderWidth: 1, borderRadius: 6, borderColor: colors.border }}>
          <Text style={{ color: colors.foreground }}>글자 크기 다시 읽기</Text>
        </DetailPressable>
      </>}
    </View>
  );
}
