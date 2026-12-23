type Snapshot<T> = { data?: T; error: string };

export const refreshSeconds = 4;

/** One shared read per source while anything is subscribed. A failed read keeps the last data. */
export function createPoll<T>(source: () => Promise<T>) {
  let state: Snapshot<T> = { error: "" };
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout>;
  let generation = 0;

  function publish(next: Snapshot<T>) {
    state = next;
    for (const listener of listeners) listener();
  }

  async function refresh() {
    clearTimeout(timer);
    if (!listeners.size) return;
    const version = ++generation;
    try {
      const data = await source();
      if (version !== generation) return;
      publish({ data, error: "" });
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
