import type { boardCounts } from "./board";
import { createPoll } from "./poll.ts";

export type Counts = typeof boardCounts._output;

export { refreshSeconds } from "./poll.ts";

// "갱신 지연" keeps the last counts; before the first answer no count is shown, never a zero.
export function countsStatus({ data: counts, error }: { data?: Counts; error: string }) {
  return { counts, stale: error !== "", loading: counts === undefined && error === "" };
}

export const createCounts = (source: () => Promise<Counts>) => createPoll(source);
export type CountsStore = ReturnType<typeof createCounts>;
