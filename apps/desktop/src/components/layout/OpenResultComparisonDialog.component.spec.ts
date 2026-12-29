// @vitest-environment happy-dom
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { QueryTab } from "@/types/database";
import { comparisonSources } from "./openResultComparison";
import OpenResultComparisonDialog from "./OpenResultComparisonDialog.vue";
vi.mock("@/components/ui/dialog", async () => {
  const { defineComponent, h } = await import("vue");
  const wrapper = defineComponent({
    setup(_p, { slots }) {
      return () => h("div", slots.default?.());
    },
  });
  return { Dialog: wrapper, DialogContent: wrapper, DialogTitle: wrapper, DialogHeader: wrapper };
});
vi.mock("./ResultSetComparisonGrid.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    default: defineComponent({
      props: { tabId: String, loadedOnly: Boolean },
      setup(props) {
        return () => h("div", { "data-loaded-only": props.loadedOnly }, props.tabId);
      },
    }),
  };
});
it("compares two independent sources, excluding the other side and retaining loaded-only mode", async () => {
  const host = document.createElement("div");
  const tabs = shallowRef(["dev", "qa", "prod"].map((id, i) => ({ id, connectionId: id, title: "query", database: "sales", mode: "query", result: { columns: ["id"], rows: [[i]], affected_rows: 0, execution_time_ms: 1, has_more: false } }) as QueryTab));
  const sources = comparisonSources(tabs.value).map((s) => ({
    ...s,
    connectionName: s.location.connectionId,
  }));
  const onClose = vi.fn();
  const app = createApp({ render: () => h(OpenResultComparisonDialog, { sources, pair: [0, 1], tabs: tabs.value, onClose }) });
  app.use(i18n).mount(host);
  try {
    const [left, right] = host.querySelectorAll("select");
    expect(left!.options[1]?.disabled).toBe(true);
    expect(right!.options[0]?.disabled).toBe(true);
    right!.value = "2";
    right!.dispatchEvent(new Event("change"));
    await nextTick();
    expect(left!.options[2]?.disabled).toBe(true);
    expect(left!.options[1]?.disabled).toBe(false);
    expect([...host.querySelectorAll("[data-loaded-only=true]")].map((el) => el.textContent)).toEqual(["dev", "prod"]);
    tabs.value = [tabs.value[0]!, tabs.value[2]!];
    await nextTick();
    expect(onClose).not.toHaveBeenCalled();
    expect(left!.options[1]?.disabled).toBe(true);
    tabs.value = [tabs.value[0]!];
    await nextTick();
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    app.unmount();
  }
});
