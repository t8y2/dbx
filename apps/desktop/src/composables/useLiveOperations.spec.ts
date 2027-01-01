import { it, expect, vi } from "vitest";
import { useExportTracker } from "./useExportTracker";
import { liveOperations, withBatchDropProgress, withLiveOperation, createLiveProgressListener } from "./useLiveOperations";
it("shares batch progress with the global update and quit guards", async () => {
  const { activeCount, hasActive } = useExportTracker();
  const before = activeCount.value;
  const progress = { value: { completed: 0, total: 2 } };
  await withBatchDropProgress(
    () => "Drop",
    progress,
    async () => {
      expect(activeCount.value).toBe(before + 1);
      expect(hasActive.value).toBe(true);
      progress.value.completed++;
      expect(liveOperations.value[0].label()).toBe("Drop · 1/2");
    },
  );
  expect(activeCount.value).toBe(before);
});

it("tracks concurrent operations independently and unregisters on success or failure", async () => {
  let finish!: (value: string) => void;
  const cancel = vi.fn(async () => {});
  let count = 1;
  const a = withLiveOperation(
    { label: () => String(count), cancel },
    () =>
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
  );
  const b = withLiveOperation({ label: () => "drop" }, async () => {
    throw new Error("test");
  });
  expect(liveOperations.value).toHaveLength(2);
  expect(liveOperations.value[0].cancel).toBeUndefined();
  await expect(b).rejects.toThrow("test");
  count = 2;
  expect(liveOperations.value[0].label()).toBe("2");
  await liveOperations.value[0].cancel?.();
  expect(cancel).toHaveBeenCalledTimes(1);
  finish("ok");
  expect(await a).toBe("ok");
  expect(liveOperations.value).toEqual([]);
});

it.each([true, false])("continues after closing the driver page until queued work completes (registration pending: %s)", (pending) => {
  const listener = createLiveProgressListener();
  let notify = (n: number) => {
    completed = n;
  };
  let completed = 0;
  const stop = vi.fn(() => {
    notify = () => {};
  });
  const endQueue = listener.retain();
  const endBatch = listener.retain();
  if (!pending) listener.attach(stop);
  listener.detach();
  if (pending) listener.attach(stop);
  endBatch();
  endBatch();
  notify(2);
  expect(completed).toBe(2);
  expect(stop).not.toHaveBeenCalled();
  endQueue();
  notify(3);
  listener.detach();
  expect(completed).toBe(2);
  expect(stop).toHaveBeenCalledTimes(1);
});
it("keeps an idle listener while mounted and disposes a late registration if already closed", () => {
  const page = createLiveProgressListener();
  const stop = vi.fn();
  page.attach(stop);
  const release = page.retain();
  release();
  expect(stop).not.toHaveBeenCalled();
  page.detach();
  expect(stop).toHaveBeenCalledTimes(1);
  const late = createLiveProgressListener();
  late.detach();
  late.attach(stop);
  expect(stop).toHaveBeenCalledTimes(2);
});
