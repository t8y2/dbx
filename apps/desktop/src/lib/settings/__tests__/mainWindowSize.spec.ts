import { it, vi, expect } from "vitest";
import { ref, nextTick } from "vue";
import { followWindowLimit } from "../mainWindowSize";
it("does not change native defaults, supports tiling and restores the default logical size", async () => {
  const unlock = ref(false);
  const apply = vi.fn(async (_size: [number, number] | null) => {});
  const stop = followWindowLimit(() => unlock.value, apply);
  await nextTick();
  expect(apply).not.toHaveBeenCalled();
  unlock.value = true;
  await nextTick();
  unlock.value = false;
  await vi.waitFor(() => expect(apply.mock.calls).toEqual([[null], [[760, 600]]]));
  stop();
});
it("reapplies a saved preference on startup", async () => {
  const apply = vi.fn(async () => {});
  const stop = followWindowLimit(() => true, apply);
  await nextTick();
  expect(apply).toHaveBeenCalledExactlyOnceWith(null);
  stop();
});
