import { ref, nextTick } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import { followDockAppearance } from "../dockAppearance";

afterEach(() => {
  vi.useRealTimers();
});

it("subscribes only while enabled, reacts immediately and performs no periodic reads", async () => {
  vi.useFakeTimers();
  const enabled = ref(false);
  const read = vi.fn().mockResolvedValue(true);
  let icon: "default" | "black" = "default";
  const set = vi.fn(async (value: "default" | "black") => {
    icon = value;
  });
  const remove = vi.fn();
  let notify!: () => void;
  const listen = vi.fn(async (refresh: () => void) => {
    notify = refresh;
    return remove;
  });
  const stop = followDockAppearance(
    () => enabled.value,
    read,
    () => icon,
    set,
    listen,
  );
  expect(listen).not.toHaveBeenCalled();
  enabled.value = true;
  await nextTick();
  await vi.advanceTimersByTimeAsync(0);
  expect(set).toHaveBeenCalledExactlyOnceWith("black");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledOnce();
  notify();
  await vi.advanceTimersByTimeAsync(0);
  expect(set).toHaveBeenCalledOnce();
  read.mockResolvedValue(false);
  notify();
  await vi.advanceTimersByTimeAsync(0);
  expect(set).toHaveBeenLastCalledWith("default");
  enabled.value = false;
  await nextTick();
  expect(remove).toHaveBeenCalledOnce();
  notify();
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(3);
  stop();
});

it("removes a listener whose registration completes after the watcher stops", async () => {
  const remove = vi.fn();
  const read = vi.fn();
  const stop = followDockAppearance(
    () => true,
    read,
    () => "default",
    async () => {},
    async () => remove,
  );
  stop();
  await nextTick();
  expect(remove).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
});

it.each([true, false])("ignores stale native reads after a newer notification or teardown (stop %s)", async (teardown) => {
  vi.useFakeTimers();
  const set = vi.fn(async () => {});
  let notify!: () => void;
  let finish!: (dark: boolean) => void;
  const read = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue(false);
  const stop = followDockAppearance(
    () => true,
    read,
    () => "default",
    set,
    async (refresh) => {
      notify = refresh;
      return vi.fn();
    },
  );
  await nextTick();
  if (teardown) stop();
  else {
    notify();
    notify();
  }
  finish(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(teardown ? 1 : 2);
  expect(set).not.toHaveBeenCalled();
  stop();
});

it("retries a failed subscription without polling after it succeeds", async () => {
  vi.useFakeTimers();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const remove = vi.fn();
  const listen = vi.fn().mockRejectedValueOnce(new Error("startup")).mockResolvedValue(remove);
  const read = vi.fn().mockResolvedValue(false);
  const stop = followDockAppearance(
    () => true,
    read,
    () => "default",
    vi.fn(),
    listen,
  );
  try {
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listen).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    log.mockRestore();
  }
  expect(remove).toHaveBeenCalledOnce();
});
