import { expect, it, vi } from "vitest";
import { ref, nextTick } from "vue";
import { followMainWindowTitle, normalizeMainWindowTitle } from "../mainWindowTitle";

it("accepts custom Unicode titles without control characters", () => {
  expect(normalizeMainWindowTitle("  研发\n环境 ")).toBe("研发 环境");
  expect(normalizeMainWindowTitle("😀".repeat(100))).toBe("😀".repeat(96));
  expect(normalizeMainWindowTitle(null)).toBe("");
});
it("restores saved titles and resets only the main desktop window", async () => {
  const title = ref("主窗口");
  const set = vi.fn(async (_title: string) => {});
  expect(followMainWindowTitle(false, () => title.value, set)).toBeUndefined();
  const stop = followMainWindowTitle(true, () => title.value, set);
  await nextTick();
  expect(set).toHaveBeenCalledExactlyOnceWith("主窗口");
  title.value = "  ";
  await vi.waitFor(() => expect(set).toHaveBeenLastCalledWith("DBX"));
  stop?.();
});
