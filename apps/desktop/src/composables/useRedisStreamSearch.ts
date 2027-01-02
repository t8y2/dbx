import { shallowRef } from "vue";
import type { RedisStreamEntry, RedisStreamPage } from "@/lib/backend/api";

const MAX_PAGES_PER_SEARCH = 10;

type StreamSearch = {
  query: string;
  items: RedisStreamEntry[];
  scanned: number;
  cursor?: string;
  status: "searching" | "partial" | "complete" | "paused" | "failed";
  pauseReason?: "stopped" | "stalled";
  error?: unknown;
};

/** Stream cursors are replayable entry IDs, not numeric collection scan sessions. */
export function useRedisStreamSearch(fetchPage: (cursor: string | undefined, query: string) => Promise<RedisStreamPage>) {
  const state = shallowRef<StreamSearch>();
  let inFlight: Promise<RedisStreamPage> | undefined;

  function reset() {
    state.value = undefined;
  }

  function stop() {
    if (state.value?.status === "searching") state.value = { ...state.value, status: "paused", pauseReason: "stopped" };
  }

  async function start(query: string) {
    const previous = state.value;
    if (!query || (previous?.query === query && previous.status === "searching")) return;
    const resume = previous?.query === query && previous.status !== "complete";
    let current: StreamSearch = resume ? { ...previous, status: "searching", pauseReason: undefined, error: undefined } : { query, items: [], scanned: 0, status: "searching" };
    state.value = current;
    // Only the latest intent can send another request or publish a response.
    if (inFlight) await inFlight.catch(() => undefined);
    if (state.value !== current) return;
    try {
      for (let i = 0; i < MAX_PAGES_PER_SEARCH && state.value === current; i++) {
        inFlight = fetchPage(current.cursor, query);
        const page = await inFlight;
        if (state.value !== current) return;
        // An older server may have ignored the filter and returned a browse page.
        if (page.scanned == null || (page.next_cursor && page.next_cursor === current.cursor)) {
          state.value = { ...current, status: "paused", pauseReason: "stalled" };
          return;
        }
        const more = Boolean(page.next_cursor);
        const pause = page.entries.length > 0 || i + 1 === MAX_PAGES_PER_SEARCH;
        current = {
          query,
          items: page.entries.length ? [...current.items, ...page.entries] : current.items,
          scanned: current.scanned + page.scanned,
          cursor: page.next_cursor,
          status: !more ? "complete" : pause ? "partial" : "searching",
        };
        state.value = current;
        if (!more || pause) return;
      }
    } catch (error) {
      if (state.value === current) state.value = { ...current, status: "failed", error };
    } finally {
      inFlight = undefined;
    }
  }

  return { state, start, stop, reset };
}
