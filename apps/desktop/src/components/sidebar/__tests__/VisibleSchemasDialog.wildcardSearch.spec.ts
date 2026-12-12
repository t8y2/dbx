// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const saveDraft = vi.fn();

function passthrough(tag: string) {
  return defineComponent({
    inheritAttrs: false,
    setup(_, { attrs, slots }) {
      return () => h(tag, attrs, slots.default?.());
    },
  });
}

vi.mock("vue-i18n", () => ({
  useI18n: () => ({ t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key) }),
}));
vi.mock("@/components/ui/button", () => ({ Button: passthrough("button") }));
vi.mock("@/components/ui/input", () => ({
  Input: defineComponent({
    inheritAttrs: false,
    props: { modelValue: String },
    emits: ["update:modelValue"],
    setup(props, { attrs, emit }) {
      return () => h("input", { ...attrs, value: props.modelValue, onInput: (event: Event) => emit("update:modelValue", (event.target as HTMLInputElement).value) });
    },
  }),
}));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: defineComponent({
    props: { open: Boolean },
    setup(props, { slots }) {
      return () => (props.open ? h("div", slots.default?.()) : null);
    },
  }),
  DialogContent: passthrough("div"),
  DialogFooter: passthrough("div"),
  DialogHeader: passthrough("div"),
  DialogTitle: passthrough("div"),
}));
vi.mock("vue-virtual-scroller", () => ({
  RecycleScroller: defineComponent({
    inheritAttrs: false,
    props: { items: { type: Array, default: () => [] } },
    setup(props, { slots }) {
      return () =>
        h(
          "div",
          (props.items as Array<{ name: string }>).map((item) => slots.default?.({ item })),
        );
    },
  }),
}));
import VisibleSchemasDialog from "@/components/sidebar/VisibleSchemasDialog.vue";

let app: ReturnType<typeof createApp> | undefined;
let root: HTMLDivElement | undefined;

beforeEach(() => {
  saveDraft.mockClear();
});

afterEach(() => {
  app?.unmount();
  root?.remove();
  app = undefined;
  root = undefined;
});

async function flush() {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
    await nextTick();
  }
}

async function mountDialog() {
  app?.unmount();
  root?.remove();
  root = document.createElement("div");
  document.body.append(root);
  app = createApp(VisibleSchemasDialog, {
    open: true,
    connectionName: "pg",
    databaseType: "postgres",
    draftSchemaNames: ["app_orders", "app_users", "billing", "information_schema", "public"],
    draftInitialSelection: [],
    "onDraft:save": saveDraft,
  });
  app.mount(root);
  await flush();
}

function rowNames(): string[] {
  return [...root!.querySelectorAll<HTMLElement>("[data-schema-row]")].map((element) => element.getAttribute("data-schema-row") ?? "");
}

function button(label: string): HTMLButtonElement {
  const element = [...root!.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === label);
  if (!element) throw new Error(`missing button ${label}`);
  return element;
}

async function typeSearch(value: string) {
  const input = root!.querySelector<HTMLInputElement>("[data-visible-schema-search]")!;
  input.value = value;
  input.dispatchEvent(new Event("input"));
  await flush();
}

async function click(element: HTMLElement) {
  element.click();
  await flush();
}

describe("VisibleSchemasDialog wildcard search (#15109)", () => {
  it("filters with the % wildcard and selects every match in one click", async () => {
    await mountDialog();
    expect(rowNames()).toEqual(["app_orders", "app_users", "billing", "public"]);

    await typeSearch("app_%");
    expect(rowNames()).toEqual(["app_orders", "app_users"]);
    expect(root!.textContent).toContain('visibleSchemas.searchMatchCount:{"count":2}');

    await click(button("visibleSchemas.selectFiltered"));
    expect(root!.textContent).toContain('visibleSchemas.selectedCount:{"selected":2,"total":5}');

    await click(button("visibleSchemas.save"));
    expect(saveDraft).toHaveBeenCalledExactlyOnceWith(["app_orders", "app_users"]);
  });

  it("keeps plain text as a case-insensitive substring search", async () => {
    await mountDialog();
    await typeSearch("APP_");
    expect(rowNames()).toEqual(["app_orders", "app_users"]);
    expect(root!.textContent).toContain('visibleSchemas.searchMatchCount:{"count":2}');
  });

  it("anchors % patterns instead of matching anywhere", async () => {
    await mountDialog();
    await typeSearch("%orders");
    expect(rowNames()).toEqual(["app_orders"]);
  });

  it("shows no rows when the pattern matches nothing", async () => {
    await mountDialog();
    await click(button("visibleSchemas.clear"));
    await typeSearch("proj_%");
    expect(rowNames()).toEqual([]);
    expect(root!.textContent).toContain("grid.noSearchResults");
    await click(button("visibleSchemas.save"));
    expect(saveDraft).toHaveBeenCalledExactlyOnceWith([]);
  });

  it("clears the query and restores every listed schema", async () => {
    await mountDialog();
    await typeSearch("app_%");
    expect(rowNames()).toEqual(["app_orders", "app_users"]);
    await typeSearch("");
    expect(rowNames()).toEqual(["app_orders", "app_users", "billing", "public"]);
  });
});
