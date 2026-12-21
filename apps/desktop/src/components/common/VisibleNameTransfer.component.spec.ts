// @vitest-environment happy-dom
import { createApp, h, nextTick, shallowRef } from "vue";
import { createI18n } from "vue-i18n";
import { expect, it, vi } from "vitest";
import en from "@/i18n/locales/en";
import VisibleNameTransfer from "./VisibleNameTransfer.vue";

vi.mock("vue-virtual-scroller", () => ({ RecycleScroller: { props: ["items"], template: '<div><slot v-for="item in items" :key="item" :item="item" /></div>' } }));

it("adds successive search results, keeps independent searches, and does not remove rule matches", async () => {
  const host = document.createElement("div");
  const selection = shallowRef(new Set(["audit", "rule_overlap"]));
  const patternMatches = shallowRef(new Set(["rule_overlap", "rule_only"]));
  const app = createApp({
    render: () =>
      h(VisibleNameTransfer, {
        names: ["audit", "order_history", "rule_overlap", "rule_only", "user_roles"],
        searchHint: "% wildcard",
        patternMatches: patternMatches.value,
        modelValue: selection.value,
        "onUpdate:modelValue": (value) => (selection.value = value),
      }),
  });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(host);
  const pane = (side: string) => host.querySelector(`[data-visible-transfer-side="${side}"]`)!;
  const row = (side: string, name: string) => pane(side).querySelector(`[data-visible-transfer-row="${name}"]`);
  const search = async (side: string, value: string) => {
    const field = pane(side).querySelector("input")!;
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
  };
  const bulkMove = async (side: string) => {
    pane(side).querySelector("button")!.click();
    await nextTick();
  };
  try {
    await search("selected", "audit");
    await search("available", "user%");
    await bulkMove("available");
    await search("available", "order");
    await bulkMove("available");
    expect([...selection.value]).toEqual(["audit", "rule_overlap", "user_roles", "order_history"]);
    expect(row("selected", "audit")).not.toBeNull();
    expect(row("selected", "user_roles")).toBeNull();
    await search("selected", "rule%");
    await bulkMove("selected");
    expect([...selection.value]).toEqual(["audit", "user_roles", "order_history"]);
    expect(row("selected", "rule_overlap")).not.toBeNull();
    expect(row("selected", "rule_only")?.querySelector("button")).toBeNull();
    expect(host.querySelector("[data-visible-transfer-summary]")?.textContent).toContain("Visible: 5");
    row("selected", "rule_overlap")?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await nextTick();
    expect(selection.value.has("rule_overlap")).toBe(false);
    await search("selected", "user");
    row("selected", "user_roles")?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await nextTick();
    expect(selection.value.has("user_roles")).toBe(false);
    const summary = host.querySelector("[data-visible-transfer-summary]")!;
    expect(summary.textContent).toContain("Additional rule matches: 2");
    patternMatches.value = new Set();
    await nextTick();
    expect(summary.textContent).not.toContain("Additional rule matches:");
    expect(summary.textContent).toContain("Visible: 2");
  } finally {
    app.unmount();
  }
});
