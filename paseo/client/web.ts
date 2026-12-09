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

type PreferenceStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};
const boardPreferenceCache = new Map<string, string>();
function boardPreferenceStorage() {
  return Platform.OS === "web"
    ? (globalThis as { localStorage?: PreferenceStorage }).localStorage
    : undefined;
}

export function readBoardPreferences(hostId: string): unknown {
  const key = "workboard:kanban:" + hostId;
  try {
    const storage = boardPreferenceStorage();
    return JSON.parse((storage ? storage.getItem(key) : boardPreferenceCache.get(key)) ?? "null");
  } catch {
    return null;
  }
}

export function writeBoardPreferences(hostId: string, value: unknown) {
  const key = "workboard:kanban:" + hostId;
  const json = JSON.stringify(value);
  boardPreferenceCache.set(key, json);
  try {
    boardPreferenceStorage()?.setItem(key, json);
  } catch {
    // This client may disallow durable browser storage.
  }
}
