import type { boardCounts } from "./board";

export type Counts = typeof boardCounts._output;

type Snapshot = { counts?: Counts; error: string };

export const refreshSeconds = 4;

// "갱신 지연" keeps the last counts; before the first answer no count is shown, never a zero.
export function countsStatus({ counts, error }: Snapshot) {
  return { counts, stale: error !== "", loading: counts === undefined && error === "" };
}

export function createCounts(source: () => Promise<Counts>) {
  let state: Snapshot = { error: "" };
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout>;
  let generation = 0;

  function publish(next: Snapshot) {
    state = next;
    for (const listener of listeners) listener();
  }

  async function refresh() {
    clearTimeout(timer);
    if (!listeners.size) return;
    const version = ++generation;
    try {
      const counts = await source();
      if (version !== generation) return;
      publish({ counts, error: "" });
    } catch (error) {
      if (version !== generation) return;
      publish({ ...state, error: String(error) });
    }
    timer = setTimeout(refresh, refreshSeconds * 1000);
  }

  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) void refresh();
      return () => {
        listeners.delete(listener);
        if (!listeners.size) { generation++; clearTimeout(timer); }
      };
    },
    refresh,
  };
}

export type CountsStore = ReturnType<typeof createCounts>;
