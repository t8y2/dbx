// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, vi } from "vitest";
import TableResultWarnings from "../TableResultWarnings.vue";
import type { QueryMessage } from "@/types/database";
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (_key: string, { count }: { count: number }) => String(count) }) }));
it("shows only warnings from the latest table response, even without matching rows", async () => {
  const messages = ref<QueryMessage[]>();
  const host = document.createElement("div");
  const app = createApp(() => h(TableResultWarnings, { messages: messages.value }));
  app.mount(host);
  try {
    expect(host.querySelector("details")).toBeNull();
    messages.value = [
      { severity: "Warning", code: "1292", message: "Truncated <b>DOUBLE</b>" },
      { severity: "INFO", message: "done" },
      { severity: "WARNING", message: "2 warnings" },
    ];
    await nextTick();
    expect(host.querySelector("summary")?.textContent).toBe("2");
    expect(host.textContent).toContain("1292");
    expect(host.textContent).toContain("<b>DOUBLE</b>");
    expect(host.querySelector("b")).toBeNull();
    expect(host.textContent).not.toContain("done");
    messages.value = [{ severity: "Note", message: "ok" }];
    await nextTick();
    expect(host.querySelector("details")).toBeNull();
  } finally {
    app.unmount();
  }
});
