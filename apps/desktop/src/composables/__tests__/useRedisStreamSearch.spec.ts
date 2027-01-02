import { describe, expect, it, vi } from "vitest";
import type { RedisStreamPage } from "@/lib/backend/api";
import { useRedisStreamSearch } from "../useRedisStreamSearch";

const match = { id: "1700000000000-51", fields: [{ field: "status", value: "Payment ReJeCtEd" }] };
const empty = { entries: [], scanned: 50, next_cursor: "1700000000000-49" };
const last = { entries: [match], scanned: 3 };
const fetcher = () => vi.fn<(cursor: string | undefined, query: string) => Promise<RedisStreamPage>>();

describe("Redis Stream content search", () => {
  it("crosses empty pages, pauses on a match and resumes without losing earlier hits", async () => {
    const read = fetcher()
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce({ ...last, next_cursor: match.id })
      .mockResolvedValueOnce({ entries: [], scanned: 4 });
    const search = useRedisStreamSearch(read);
    await search.start("reject");
    expect(search.state.value).toMatchObject({ status: "partial", scanned: 53, items: [match] });
    expect(read).toHaveBeenCalledTimes(2);
    await search.start("reject");
    expect(read.mock.calls).toEqual([
      [undefined, "reject"],
      [empty.next_cursor, "reject"],
      [match.id, "reject"],
    ]);
    expect(search.state.value).toMatchObject({ status: "complete", scanned: 57, items: [match] });
  });

  it("bounds a sparse search and does not report no matches until the end", async () => {
    let index = 0;
    const read = fetcher().mockImplementation(async () => ({ ...empty, next_cursor: `${++index}-0` }));
    const search = useRedisStreamSearch(read);
    await search.start("absent");
    expect(read).toHaveBeenCalledTimes(10);
    expect(search.state.value).toMatchObject({ status: "partial", scanned: 500, items: [] });
    read.mockResolvedValueOnce({ entries: [], scanned: 1 });
    await search.start("absent");
    expect(read).toHaveBeenLastCalledWith("10-0", "absent");
    expect(search.state.value).toMatchObject({ status: "complete", scanned: 501, items: [] });
  });

  it("retries only the failed page", async () => {
    const read = fetcher().mockResolvedValueOnce(empty).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(last);
    const search = useRedisStreamSearch(read);
    await search.start("reject");
    expect(search.state.value).toMatchObject({ status: "failed", scanned: 50 });
    await search.start("reject");
    expect(read).toHaveBeenLastCalledWith(empty.next_cursor, "reject");
    expect(search.state.value).toMatchObject({ status: "complete", items: [match], scanned: 53 });
  });

  it("discards stale pages and serializes rapid replacements after a stop or key change", async () => {
    let release!: (page: RedisStreamPage) => void;
    const read = fetcher()
      .mockReturnValueOnce(new Promise((resolve) => (release = resolve)))
      .mockResolvedValueOnce(last);
    const search = useRedisStreamSearch(read);
    const first = search.start("old");
    search.stop();
    expect(search.state.value?.status).toBe("paused");
    const second = search.start("old");
    search.reset();
    const third = search.start("reject");
    expect(read).toHaveBeenCalledTimes(1);
    release(empty);
    await Promise.all([first, second, third]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith(undefined, "reject");
    expect(search.state.value).toMatchObject({ status: "complete", query: "reject", items: [match], scanned: 3 });
  });

  it("never treats an unfiltered browse response or a stalled cursor as a completed search", async () => {
    const read = fetcher()
      .mockResolvedValueOnce({ entries: [match] })
      .mockResolvedValue(empty);
    const search = useRedisStreamSearch(read);
    await search.start("absent");
    expect(search.state.value).toMatchObject({ pauseReason: "stalled", items: [], scanned: 0 });
    await search.start("absent");
    expect(search.state.value).toMatchObject({ pauseReason: "stalled", items: [], scanned: 50 });
    expect(read).toHaveBeenCalledTimes(3);
  });
});
