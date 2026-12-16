// Only one board screen per host polls. The host may keep earlier board screens mounted underneath a newer one
// (the plugin SDK cannot close or replace a screen), so each mounted board asks here whether it is the visible one.

type Params = Record<string, string>;
type Screen = { screenId: string; params: Params } | null;
type Entry = { id: number; params: Params };

const sameParams = (a: Params, b: Params) => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
};

export function createActiveBoards() {
  const mounted = new Map<string, Entry[]>();
  // The sidebar reports which plugin screen is open on a host. undefined: not reported (sidebar not shown).
  const screens = new Map<string, Screen | undefined>();
  const listeners = new Set<() => void>();
  let next = 0;
  const notify = () => { for (const listener of listeners) listener(); };

  function isActive(hostId: string, id: number) {
    const list = mounted.get(hostId) ?? [];
    const newest = list[list.length - 1];
    if (!newest) return false;
    const screen = screens.get(hostId);
    if (screen === undefined) return newest.id === id;
    if (screen === null || screen.screenId !== "board") return false;
    // The open screen's params identify which of the stacked boards is showing (a Back returns to an older one).
    const shown = [...list].reverse().find((entry) => sameParams(entry.params, screen.params)) ?? newest;
    return shown.id === id;
  }

  return {
    // Register a mounted board; returns its id and a function to unregister it.
    mount(hostId: string, params: Params) {
      const entry = { id: ++next, params };
      mounted.set(hostId, [...(mounted.get(hostId) ?? []), entry]);
      notify();
      return {
        id: entry.id,
        unmount() {
          mounted.set(hostId, (mounted.get(hostId) ?? []).filter((value) => value.id !== entry.id));
          notify();
        },
      };
    },
    setScreen(hostId: string, screen: Screen | undefined) {
      const before = screens.get(hostId);
      if (before === screen || (before && screen && before.screenId === screen.screenId && sameParams(before.params, screen.params))) return;
      screens.set(hostId, screen);
      notify();
    },
    isActive,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export const activeBoards = createActiveBoards();
