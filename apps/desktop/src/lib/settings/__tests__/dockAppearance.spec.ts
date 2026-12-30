import { ref, nextTick } from "vue";
import { expect, it, vi } from "vitest";
import { followDockAppearance } from "../dockAppearance";
it("waits for desktop settings and follows appearance only when requested", async () => {
  const enabled = ref(false),
    dark = ref(true);
  const icon = ref<"default" | "black">("default");
  const set = vi.fn(async (value: "default" | "black") => {
    icon.value = value;
  });
  const stop = followDockAppearance(
    () => enabled.value,
    () => dark.value,
    () => icon.value,
    set,
  );
  await nextTick();
  expect(set).not.toHaveBeenCalled();
  enabled.value = true;
  await vi.waitFor(() => expect(icon.value).toBe("black"));
  dark.value = false;
  await vi.waitFor(() => expect(icon.value).toBe("default"));
  enabled.value = false;
  dark.value = true;
  await nextTick();
  await nextTick();
  expect(set).toHaveBeenCalledTimes(2);
  stop();
});
it("does not rewrite the matching startup icon or an obsolete change", async () => {
  const dark = ref(true);
  const set = vi.fn(async () => {});
  const stop = followDockAppearance(
    () => true,
    () => dark.value,
    () => "black",
    set,
  );
  await nextTick();
  expect(set).not.toHaveBeenCalled();
  dark.value = false;
  stop();
  await nextTick();
  expect(set).not.toHaveBeenCalled();
});
