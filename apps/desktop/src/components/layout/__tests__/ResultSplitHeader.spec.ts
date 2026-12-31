// @vitest-environment happy-dom
import { createApp, h } from "vue";
import { it, expect, vi } from "vitest";
import i18n from "@/i18n";
import ResultSplitHeader from "../ResultSplitHeader.vue";
it("selects by real result index, not its position among non-active tables", () => {
  const host = document.createElement("div");
  const onSelect = vi.fn();
  const onClose = vi.fn();
  const items = [2, 7].map((index, i) => ({ index, n: i + 1, label: "test", labelTruncated: false, incomplete: false, result: { columns: ["n"], rows: [[index]], affected_rows: 0, execution_time_ms: 0 } }));
  const app = createApp(() => h(ResultSplitHeader, { items, index: 7, onSelect, onClose })).use(i18n);
  app.mount(host);
  try {
    const select = host.querySelector("select")!;
    expect(select.value).toBe("7");
    select.value = "2";
    select.dispatchEvent(new Event("change"));
    expect(onSelect).toHaveBeenCalledWith(2);
    host.querySelector("button")!.click();
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    app.unmount();
  }
});
