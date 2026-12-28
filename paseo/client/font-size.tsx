import { createContext, useContext, type ReactNode } from "react";
import { StyleSheet, Text as NativeText, type TextInputProps, type TextProps } from "react-native";
import { useSettings } from "@getpaseo/plugin/client";
import { TextInput as HostTextInput } from "@getpaseo/plugin/client/ui";
import { fontSizeSettings, scaledText } from "../shared/font-size";

const FontScaleContext = createContext(1);

/** Wrap every surface the plugin registers, so its text follows the saved size. */
export function FontSize({ children }: { children: ReactNode }) {
  const settings = useSettings(fontSizeSettings);
  return <FontScaleContext value={settings.status === "ready" ? settings.values.scale : 1}>{children}</FontScaleContext>;
}

/** Use these two instead of the originals. Styles keep the sizes for 100%. */
export function Text({ style, ...props }: TextProps) {
  return <NativeText {...props} style={[style, scaledText(StyleSheet.flatten(style), useContext(FontScaleContext))]} />;
}

export function TextInput({ style, ...props }: TextInputProps) {
  return <HostTextInput {...props} style={[style, scaledText(StyleSheet.flatten(style), useContext(FontScaleContext))]} />;
}
