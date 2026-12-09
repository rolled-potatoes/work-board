import { Platform, type View } from "react-native";

type RowElement = {
  parentElement: RowElement | null;
  previousElementSibling: RowElement | null;
  matches(selector: string): boolean;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
};

// SidebarRow exposes no accessible label override. On Paseo web its passive
// trailing slot also gets a tab stop. Keep the host's click handlers on both.
export function labelDecisionRow(indicator: View | null, description: string) {
  if (Platform.OS !== "web" || !indicator) return;
  const slot = (indicator as unknown as RowElement).parentElement;
  const button = slot?.previousElementSibling;
  if (!slot || !button?.matches('[role="button"], button')) return;

  const label = button.getAttribute("aria-label");
  if (!label) return;
  const tabIndex = slot.getAttribute("tabindex");
  button.setAttribute("aria-label", label + ", " + description);
  slot.removeAttribute("tabindex");
  slot.setAttribute("aria-hidden", "true");
  return () => {
    button.setAttribute("aria-label", label);
    slot.removeAttribute("aria-hidden");
    if (tabIndex !== null) slot.setAttribute("tabindex", tabIndex);
  };
}

export function focusBoardControl(control: View | null) {
  if (Platform.OS !== "web") {
    control?.focus();
    return;
  }
  (control as unknown as { focus(options: { preventScroll: boolean }): void } | null)
    ?.focus({ preventScroll: true });
}

// Read the web setting written before Paseo device settings were adopted.
export function readLegacyBoardPreferences(hostId: string): unknown {
  if (Platform.OS !== "web") return null;
  try {
    const storage = (globalThis as { localStorage?: { getItem(key: string): string | null } }).localStorage;
    return JSON.parse(storage?.getItem("workboard:kanban:" + hostId) ?? "null");
  } catch {
    return null;
  }
}
