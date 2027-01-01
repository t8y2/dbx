// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, shallowRef } from "vue";
import { useDuplicateColumnNotice } from "../useDuplicateColumnNotice";

describe("duplicate column notice", () => {
  const scopes: ReturnType<typeof effectScope>[] = [];

  function grid() {
    const scope = effectScope();
    scopes.push(scope);
    const result = shallowRef({});
    return { result, ...scope.run(() => useDuplicateColumnNotice(() => result.value))! };
  }

  afterEach(() => {
    scopes.splice(0).forEach((scope) => scope.stop());
    localStorage.clear();
    vi.useRealTimers();
  });

  it("dismisses only the current result with the close button", async () => {
    const first = grid();
    first.duplicateWarningDismissed.value = true;
    expect(grid().duplicateWarningDismissed.value).toBe(false);
    first.result.value = {};
    await nextTick();
    expect(first.duplicateWarningDismissed.value).toBe(false);
  });

  it("shares the preference across grids and expires on the next local day", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 23, 59));
    const first = grid();
    const second = grid();
    first.hideDuplicateWarningToday();
    await nextTick();
    expect(second.duplicateWarningDismissed.value).toBe(true);
    first.result.value = {};
    await nextTick();
    expect(first.duplicateWarningDismissed.value).toBe(true);
    expect(grid().duplicateWarningDismissed.value).toBe(true);

    vi.setSystemTime(new Date(2027, 0, 1, 0, 1));
    first.result.value = {};
    await nextTick();
    expect(first.duplicateWarningDismissed.value).toBe(false);
    expect(grid().duplicateWarningDismissed.value).toBe(false);
  });
});
