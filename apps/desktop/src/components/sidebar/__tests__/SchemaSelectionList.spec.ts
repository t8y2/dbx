// @vitest-environment happy-dom
import { createApp, h, nextTick, ref, type App, type VNode } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, describe, expect, it, vi } from "vitest";
import SchemaSelectionList from "../SchemaSelectionList.vue";

vi.mock("vue-virtual-scroller", () => ({
  RecycleScroller: {
    props: ["items"],
    setup:
      (props: { items: unknown[] }, { slots }: { slots: { default: (value: { item: unknown; active: boolean }) => VNode[] } }) =>
      () =>
        h(
          "div",
          props.items.flatMap((item) => slots.default({ item, active: true })),
        ),
  },
}));
let app: App;
afterEach(() => {
  app?.unmount();
  document.body.innerHTML = "";
});
async function mount(selected = ["APP"], names = ["APP", "SALES", "SYS", "SYSRAC"], systemNames?: Set<string>) {
  const selection = ref(new Set(selected));
  const candidates = ref(names);
  app = createApp({ render: () => h(SchemaSelectionList, { names: candidates.value, databaseType: "oracle", systemNames, modelValue: selection.value, "onUpdate:modelValue": (value: Set<string>) => (selection.value = value) }) });
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, messages: { en: {} } }));
  const host = document.createElement("div");
  document.body.append(host);
  app.mount(host);
  await nextTick();
  return { selection, candidates };
}
const row = (name: string) => document.querySelector<HTMLLabelElement>(`[data-visible-transfer-row="${name}"]`);
const groupCheckbox = () => document.querySelector<HTMLInputElement>('[data-schema-group="system"] input[type="checkbox"]')!;
async function search(side: "available" | "selected", text: string) {
  const input = document.querySelector<HTMLInputElement>(`[data-visible-transfer-side="${side}"] input[placeholder]`)!;
  input.value = text;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
}
const group = () => document.querySelector<HTMLButtonElement>('[data-schema-group="system"] button[aria-expanded]')!;
describe("grouped schema selection", () => {
  it("collapses system schemas without changing the selected scope", async () => {
    const { selection } = await mount();
    expect(row("APP")).toBeTruthy();
    expect(row("SYS")).toBeNull();
    group().click();
    await nextTick();
    row("SYS")!.querySelector("input")!.click();
    await nextTick();
    expect([...selection.value]).toEqual(["APP"]);
    document.querySelector<HTMLButtonElement>('[data-visible-transfer-move="available"]')!.click();
    await nextTick();
    group().click();
    await nextTick();
    expect(row("SYS")).toBeNull();
    expect([...selection.value]).toEqual(["APP", "SYS"]);
  });
  it("expands existing system choices and searches both groups without selecting matches", async () => {
    const { selection } = await mount(["APP", "SYS"]);
    expect(row("SYS")).toBeTruthy();
    group().click();
    await nextTick();
    await search("available", "sysrac");
    expect(row("SYSRAC")).toBeTruthy();
    expect(row("APP")).toBeTruthy();
    await search("selected", "sys");
    expect(row("SYS")).toBeTruthy();
    expect(row("APP")).toBeNull();
    await search("selected", "");
    expect(row("SYS")).toBeNull();
    expect([...selection.value]).toEqual(["APP", "SYS"]);
  });
  it("selects a group as a snapshot and leaves newly discovered names unchecked", async () => {
    const { candidates, selection } = await mount();
    groupCheckbox().click();
    await nextTick();
    expect([...selection.value]).toEqual(["APP", "SYS", "SYSRAC"]);
    candidates.value.push("SYSBACKUP");
    await nextTick();
    expect(selection.value.has("SYSBACKUP")).toBe(false);
    expect(groupCheckbox().indeterminate).toBe(true);
  });
  it("uses the driver's list even if the built-in system schema names differ", async () => {
    await mount([], ["APP", "SYS"], new Set(["APP"]));
    expect(row("SYS")).toBeTruthy();
    expect(row("APP")).toBeNull();
  });
});
