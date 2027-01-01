import { describe, expect, it, vi } from "vitest";
import { runBatchTableTruncate } from "@/lib/table/batchTableTruncate";

describe("batch table truncate", () => {
  it("refreshes completed targets before propagating a later failure", async () => {
    const execute = vi.fn(async (table: string) => {
      if (table === "locked") throw new Error("permission denied");
    });
    const refreshSucceeded = vi.fn(async () => undefined);

    await expect(runBatchTableTruncate(["orders", "locked", "customers"], execute, refreshSucceeded)).rejects.toThrow("permission denied");

    expect(execute).toHaveBeenCalledTimes(2);
    expect(refreshSucceeded).toHaveBeenCalledOnce();
    expect(refreshSucceeded).toHaveBeenCalledWith(["orders"]);
  });

  it("does not refresh when the first target fails", async () => {
    const refreshSucceeded = vi.fn(async () => undefined);

    await expect(
      runBatchTableTruncate(
        ["locked"],
        async () => {
          throw new Error("permission denied");
        },
        refreshSucceeded,
      ),
    ).rejects.toThrow("permission denied");

    expect(refreshSucceeded).not.toHaveBeenCalled();
  });
});

it("reports all failures after refreshing only completed truncations", async () => {
  const refresh = vi.fn(async () => {});
  await expect(
    runBatchTableTruncate(
      ["a", "b", "c", "d"],
      async (name) => {
        if (name === "a" || name === "c") throw new Error("locked");
      },
      refresh,
      { continueOnError: true, label: (t) => t },
    ),
  ).rejects.toThrow("a: locked\nc: locked");
  expect(refresh).toHaveBeenCalledExactlyOnceWith(["b", "d"]);
});

it("stops after a declined guard even when continuing after statement errors", async () => {
  const refresh = vi.fn(async () => {});
  const execute = vi.fn(async (name: string) => name !== "b");
  expect(await runBatchTableTruncate(["a", "b", "c"], execute, refresh, { continueOnError: true, label: (t) => t })).toBe(false);
  expect(execute).toHaveBeenCalledTimes(2);
  expect(refresh).toHaveBeenCalledExactlyOnceWith(["a"]);
});

it("reports the unattempted tail when truncation stops on a failure", async () => {
  const refresh = vi.fn(async () => {});
  await expect(
    runBatchTableTruncate(
      ["ok", "locked", "later"],
      async (name) => {
        if (name === "locked") throw new Error("denied");
      },
      refresh,
      { continueOnError: false, label: (name) => name, stopped: (done, skipped) => done + " done, " + skipped + " skipped" },
    ),
  ).rejects.toThrow("locked: denied\n1 done, 1 skipped");
  expect(refresh).toHaveBeenCalledExactlyOnceWith(["ok"]);
});
