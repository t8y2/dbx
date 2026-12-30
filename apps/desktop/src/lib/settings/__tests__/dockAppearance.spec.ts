import { ref, nextTick } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import { followDockAppearance } from "../dockAppearance";

afterEach(() => {
  vi.useRealTimers();
});

it("reads native appearance only while enabled and skips an unchanged icon", async () => {
  vi.useFakeTimers();
  const enabled = ref(false);
  const read = vi.fn().mockResolvedValue(true);
  let icon: "default" | "black" = "default";
  const set = vi.fn(async (value: "default" | "black") => {
    icon = value;
  });
  const stop = followDockAppearance(
    () => enabled.value,
    read,
    () => icon,
    set,
  );
  expect(read).not.toHaveBeenCalled();
  enabled.value = true;
  await nextTick();
  await vi.advanceTimersByTimeAsync(5000);
  expect(set).toHaveBeenCalledExactlyOnceWith("black");
  read.mockResolvedValue(false);
  await vi.advanceTimersByTimeAsync(5000);
  expect(set).toHaveBeenLastCalledWith("default");
  enabled.value = false;
  await nextTick();
  await vi.advanceTimersByTimeAsync(5000);
  expect(read).toHaveBeenCalledTimes(3);
  stop();
});

it("ignores a native preference read that completes after the watcher stops", async () => {
  const set = vi.fn(async () => {});
  const stop = followDockAppearance(
    () => true,
    async () => true,
    () => "default",
    set,
  );
  stop();
  await nextTick();
  expect(set).not.toHaveBeenCalled();
});
