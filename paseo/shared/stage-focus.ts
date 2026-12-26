// Rules for the board's "stage view": a stage opened from the sidebar counts, over all projects and all time.

let sequence = 0;
// Unique across page reloads and plugin reloads, so a request is never mistaken for an earlier one.
export const newRequestId = () => `${Date.now().toString(36)}-${(++sequence).toString(36)}`;

export type FocusRequest<S extends string> = { kind: "stage"; stage: S } | { kind: "home" }
  | { kind: "card"; card: string; archived: boolean } | null;

export function cardRequest({ card, archived }: Record<string, string>) {
  return card ? { kind: "card" as const, card, archived: archived === "1" } : null;
}

// A request is applied once per host. Reopening the screen with params that were already applied (returning from a chat,
// even to an older history entry) is not a new request.
export function takeRequest<S extends string>(
  consumed: Map<string, Set<string>>, hostId: string, params: Record<string, string>, isStage: (value: string) => value is S,
): FocusRequest<S> {
  const { stage, n, home, card } = params;
  const id = home ?? n;
  const seen = consumed.get(hostId) ?? new Set<string>();
  if (!id || seen.has(id)) return null;
  if (home === undefined && !card && !(stage && isStage(stage))) return null;
  seen.add(id);
  while (seen.size > 200) {
    const oldest = seen.values().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
  consumed.set(hostId, seen);
  if (card) return cardRequest(params);
  return home !== undefined ? { kind: "home" } : { kind: "stage", stage: stage as S };
}

// Pressing a stage header: the saved fold is the base, so folding another stage never erases the opened stage's saved fold.
export function pressFold<S extends string>(saved: S[], key: S, focus: S | null): { saved: S[] | null; focus: S | null } {
  const folded = saved.includes(key);
  // The opened stage is shown unfolded only for this view. Pressing it returns to the saved fold (or folds it if it was open).
  if (focus === key) return { saved: folded ? null : [...saved, key], focus: null };
  return { saved: folded ? saved.filter((value) => value !== key) : [...saved, key], focus };
}
