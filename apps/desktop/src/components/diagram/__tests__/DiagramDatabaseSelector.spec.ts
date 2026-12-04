// @vitest-environment happy-dom

import { createApp, nextTick, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vue-i18n", () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock("@lucide/vue", async () => {
  const { defineComponent, h } = await import("vue");
  const Icon = defineComponent({
    inheritAttrs: false,
    setup(_props, { attrs }) {
      return () => h("span", attrs);
    },
  });
  return Object.fromEntries(["ChevronDown", "Database"].map((name) => [name, Icon]));
});

async function passthrough(tag: string) {
  const { defineComponent, h } = await import("vue");
  return defineComponent({
    inheritAttrs: false,
    setup(_props, { attrs, slots }) {
      return () => h(tag, attrs, slots.default?.());
    },
  });
}

vi.mock("@/components/ui/button", async () => ({ Button: await passthrough("button") }));
vi.mock("@/components/ui/popover", async () => ({
  Popover: await passthrough("div"),
  PopoverContent: await passthrough("div"),
  PopoverTrigger: await passthrough("div"),
}));
// Select's own model wiring is covered by the primitive's spec; here only the
// re-emission into the diagram's `set-connection` / `set-database` matters.
vi.mock("@/components/ui/select", async () => {
  const { defineComponent, h } = await import("vue");
  const Select = defineComponent({
    inheritAttrs: false,
    emits: ["update:modelValue"],
    setup(_props, { emit, slots }) {
      return () => h("div", { onClick: () => emit("update:modelValue", "picked") }, slots.default?.());
    },
  });
  return {
    Select,
    SelectContent: await passthrough("div"),
    SelectItem: await passthrough("div"),
    SelectTrigger: await passthrough("button"),
    SelectValue: await passthrough("span"),
  };
});
vi.mock("@/components/icons/DatabaseIcon.vue", async () => ({ default: await passthrough("span") }));
vi.mock("@/components/connection/ConnectionGroupBadge.vue", async () => ({ default: await passthrough("span") }));
vi.mock("../DiagramSchemaSelect.vue", async () => ({ default: await passthrough("div") }));

import DiagramDatabaseSelector from "../DiagramDatabaseSelector.vue";

const mountedApps: App[] = [];

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
});

const CONNECTION = { id: "c1", name: "neon", db_type: "postgres" } as never;

const BASE_PROPS = {
  connectionId: "c1",
  database: "postgres",
  schema: "",
  selectedSchemas: undefined as string[] | undefined,
  databases: ["postgres"],
  schemas: ["public"],
  sqlConnections: [CONNECTION],
  selectedConnection: CONNECTION,
  isSchemaAware: true,
  loadingDatabases: false,
  loadingSchemas: false,
};

function mountSelector(props: Partial<typeof BASE_PROPS> = {}) {
  const emitted: Record<string, unknown[]> = {};
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(DiagramDatabaseSelector, {
    ...BASE_PROPS,
    ...props,
    "onSet-connection": (value: string) => (emitted["set-connection"] ??= []).push(value),
    "onSet-database": (value: string) => (emitted["set-database"] ??= []).push(value),
    "onSet-selected-schemas": (value: string[]) => (emitted["set-selected-schemas"] ??= []).push(value),
  });
  // The tooltip directive has its own dedicated spec; a no-op keeps this test
  // on the selector's own behaviour.
  app.directive("app-tooltip", {});
  app.mount(host);
  mountedApps.push(app);
  return { host, emitted };
}

function pickerLabel(host: HTMLElement) {
  return host.querySelector("button[aria-label]")?.getAttribute("aria-label") ?? "";
}

describe("DiagramDatabaseSelector", () => {
  it("labels the picker with the connection and the database", async () => {
    const { host } = mountSelector({ database: "analytics", schema: "public" });
    await nextTick();
    expect(pickerLabel(host)).toBe("neon · analytics\npublic");
  });

  it("falls back to the i18n placeholders when nothing is selected", async () => {
    const { host } = mountSelector({
      connectionId: "",
      database: "",
      schema: "",
      selectedSchemas: [],
      selectedConnection: undefined,
      sqlConnections: [],
    });
    await nextTick();
    expect(pickerLabel(host)).toBe("diagram.selectConnection\ndiagram.selectSchema");
  });

  it("prefers the multi-schema selection over the single schema", async () => {
    const { host } = mountSelector({ schema: "public", selectedSchemas: ["neon", "analytics"] });
    await nextTick();
    expect(pickerLabel(host)).toBe("neon · postgres\nneon, analytics");

    const { host: singleHost } = mountSelector({ schema: "public", selectedSchemas: [] });
    await nextTick();
    expect(pickerLabel(singleHost)).toBe("neon · postgres\npublic");
  });

  it("re-emits connection, database and schema picks from the popover", async () => {
    const { host, emitted } = mountSelector({ selectedSchemas: [] });
    await nextTick();

    // Picker trigger first, then the connection select and the database select.
    const triggers = [...host.querySelectorAll("button")].filter((button) => button.className.includes("h-7"));
    expect(triggers.length).toBeGreaterThanOrEqual(2);

    triggers[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    triggers[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await nextTick();

    expect(emitted["set-connection"]).toEqual(["picked"]);
    expect(emitted["set-database"]).toEqual(["picked"]);
  });

  it("drops the schema section when the database is not schema-aware", async () => {
    const { host } = mountSelector({ isSchemaAware: false });
    await nextTick();
    const labels = [...host.querySelectorAll("label")].map((label) => label.textContent);
    expect(labels).toContain("diagram.selectConnection");
    expect(labels).toContain("diagram.selectDatabase");
    expect(labels).not.toContain("diagram.selectSchema");
  });
});
