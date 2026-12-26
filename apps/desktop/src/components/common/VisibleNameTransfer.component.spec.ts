// @vitest-environment happy-dom
import { createApp, h, nextTick, shallowRef } from "vue";
import { createI18n } from "vue-i18n";
import { expect, it, vi } from "vitest";
import en from "@/i18n/locales/en";
import VisibleNameTransfer from "./VisibleNameTransfer.vue";

vi.mock("vue-virtual-scroller", () => ({ RecycleScroller: { props: ["items"], template: '<div><slot v-for="item in items" :key="item" :item="item" :active="true" /></div>' } }));

it("stages checked search results before moving them and preserves the existing visibility filter", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const selection = shallowRef(new Set(["audit", "rule_overlap"]));
  const patternMatches = shallowRef(new Set(["rule_overlap", "rule_only"]));
  const app = createApp({
    render: () =>
      h(VisibleNameTransfer, {
        names: ["audit", "order_history", "rule_overlap", "rule_only", "user_roles", "user_settings", "inventory"],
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
    const field = pane(side).querySelector<HTMLInputElement>('input:not([type="checkbox"])')!;
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
  };
  const rowCheckbox = (side: string, name: string) => row(side, name)!.querySelector<HTMLInputElement>("input")!;
  const selectResults = (side: string) => pane(side).querySelector<HTMLInputElement>("[data-visible-transfer-check-results]")!;
  const arrow = (side: string) => host.querySelector<HTMLButtonElement>(`[data-visible-transfer-move="${side}"]`)!;
  const click = async (element: HTMLElement) => {
    element.click();
    await nextTick();
  };
  try {
    expect(host.querySelectorAll("button")).toHaveLength(2);
    expect(arrow("available").disabled).toBe(true);
    expect(arrow("selected").disabled).toBe(true);
    await search("selected", "audit");
    await search("available", "user%");
    await click(rowCheckbox("available", "user_roles"));
    expect(selectResults("available").indeterminate).toBe(true);
    await click(selectResults("available"));
    expect(rowCheckbox("available", "user_settings").checked).toBe(true);
    expect([...selection.value]).toEqual(["audit", "rule_overlap"]);
    await search("available", "order");
    expect(arrow("available").disabled).toBe(true);
    await click(selectResults("available"));
    await click(arrow("available"));
    expect([...selection.value]).toEqual(["audit", "rule_overlap", "order_history"]);
    await search("available", "user%");
    expect(selectResults("available").checked).toBe(true);
    await click(arrow("available"));
    expect([...selection.value]).toEqual(["audit", "rule_overlap", "order_history", "user_roles", "user_settings"]);
    expect(row("available", "user_roles")).toBeNull();
    expect(row("selected", "audit")).not.toBeNull();
    expect(row("selected", "user_roles")).toBeNull();
    await search("selected", "rule%");
    expect(rowCheckbox("selected", "rule_only").disabled).toBe(true);
    await click(selectResults("selected"));
    expect(rowCheckbox("selected", "rule_only").checked).toBe(false);
    await click(arrow("selected"));
    expect([...selection.value]).toEqual(["audit", "order_history", "user_roles", "user_settings"]);
    expect(row("selected", "rule_overlap")).not.toBeNull();
    expect(rowCheckbox("selected", "rule_overlap").disabled).toBe(true);
    expect(arrow("selected").disabled).toBe(true);
    expect(host.querySelector("[data-visible-transfer-summary]")?.textContent).toContain("Visible: 6");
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
    expect(summary.textContent).toContain("Visible: 3");
  } finally {
    app.unmount();
    host.remove();
  }
});

it("discards staged checks when parent changes remove or move an object", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const names = shallowRef(["orders", "mysql"]);
  const selection = shallowRef(new Set(["mysql"]));
  const patternMatches = shallowRef(new Set<string>());
  const app = createApp({
    render: () =>
      h(VisibleNameTransfer, {
        names: names.value,
        searchHint: "% wildcard",
        patternMatches: patternMatches.value,
        modelValue: selection.value,
        "onUpdate:modelValue": (value) => (selection.value = value),
      }),
  });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(host);
  const checkbox = (name: string) => host.querySelector<HTMLInputElement>(`[data-visible-transfer-row="${name}"] input`)!;
  const arrow = (side: string) => host.querySelector<HTMLButtonElement>(`[data-visible-transfer-move="${side}"]`)!;
  try {
    checkbox("mysql").click();
    checkbox("orders").click();
    await nextTick();
    expect(arrow("selected").disabled).toBe(false);

    // The system-object toggle updates the names and the saved selection together.
    names.value = ["orders"];
    selection.value = new Set();
    await nextTick();
    names.value = ["orders", "mysql"];
    await nextTick();
    expect(checkbox("orders").checked).toBe(true);
    checkbox("orders").click();
    checkbox("mysql").click();
    await nextTick();
    arrow("available").click();
    await nextTick();
    expect(selection.value.has("mysql")).toBe(true);
    expect(checkbox("mysql").checked).toBe(false);
    expect(arrow("selected").disabled).toBe(true);

    checkbox("mysql").click();
    await nextTick();
    patternMatches.value = new Set(["mysql"]);
    selection.value = new Set();
    await nextTick();
    expect(checkbox("mysql").disabled).toBe(true);
    selection.value = new Set(["mysql"]);
    await nextTick();
    expect(checkbox("mysql").checked).toBe(false);
    expect(arrow("selected").disabled).toBe(true);
  } finally {
    app.unmount();
    host.remove();
  }
});
