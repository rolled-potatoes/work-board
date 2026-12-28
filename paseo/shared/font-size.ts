import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const fontScales = [1, 1.1, 1.25, 1.5] as const;
export type FontScale = typeof fontScales[number];

export const fontSizeSettings = defineSettings({
  id: "font-size",
  scope: "device",
  version: 1,
  schema: z.object({ scale: z.literal(fontScales).catch(1) }),
});

/** React Native draws text without a size at 14. */
const defaultFontSize = 14;

/** The size overrides that enlarge a text style. At 100% there are none, so the original look stays as it is. */
export function scaledText(style: { fontSize?: unknown; lineHeight?: unknown } | undefined, scale: number) {
  if (scale === 1) return undefined;
  const { fontSize, lineHeight } = style ?? {};
  return {
    fontSize: (typeof fontSize === "number" ? fontSize : defaultFontSize) * scale,
    ...(typeof lineHeight === "number" ? { lineHeight: lineHeight * scale } : {}),
  };
}
