// @vitest-environment happy-dom
import { createApp, defineComponent, h, inject, nextTick, provide, type App } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_EDITOR_SETTINGS, useSettingsStore } from "@/stores/settingsStore";

const backend = vi.hoisted(() => ({ loadEditorSettings: vi.fn(), saveEditorSettings: vi.fn() }));
vi.mock("@/lib/backend/api", () => backend);

const SELECT_CTX = Symbol("select");
vi.mock("@/components/ui/select", () => ({
  Select: defineComponent({
    name: "SelectStub",
    props: { modelValue: String, disabled: Boolean },
    emits: ["update:modelValue"],
    setup(props, { emit, slots }) {
      provide(SELECT_CTX, {
        get value() {
          return props.modelValue ?? "";
        },
        get disabled() {
          return !!props.disabled;
        },
        setValue: (next: string) => emit("update:modelValue", next),
      });
      return () => h("div", { "data-select-root": "" }, slots.default?.());
    },
  }),
  SelectTrigger: defineComponent({
    name: "SelectTriggerStub",
    inheritAttrs: false,
    setup(_props, { attrs, slots }) {
      const ctx = inject<{ value: string; disabled: boolean; setValue: (v: string) => void }>(SELECT_CTX)!;
      return () =>
        h(
          "select",
          {
            "aria-label": attrs["aria-label"],
            value: ctx.value,
            disabled: ctx.disabled,
            onChange: (event: Event) => ctx.setValue((event.target as HTMLSelectElement).value),
          },
          [h("option", { value: "top" }, "top"), h("option", { value: "group" }, "group"), h("option", { value: "hidden" }, "hidden"), slots.default?.()],
        );
    },
  }),
  SelectValue: defineComponent({ name: "SelectValueStub", setup: () => () => null }),
  SelectContent: defineComponent({ name: "SelectContentStub", setup: () => () => null }),
  SelectItem: defineComponent({ name: "SelectItemStub", setup: () => () => null }),
}));

import TabMenuPreferencesDialog from "../TabMenuPreferencesDialog.vue";

const apps: App[] = [];

async function flush() {
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
}

function row(id: string) {
  const el = document.querySelector<HTMLElement>(`[data-menu-preference="${id}"]`);
  expect(el, id).not.toBeNull();
  return el!;
}

function selectFor(id: string) {
  return row(id).querySelector<HTMLSelectElement>("select");
}

function button(name: string) {
  const result = [...document.querySelectorAll<HTMLButtonElement>("button")].find((el) => el.getAttribute("aria-label") === name || el.textContent?.trim() === name);
  expect(result, name).toBeDefined();
  return result!;
}

function primaryOrder() {
  const firstSection = document.querySelector("section");
  expect(firstSection).not.toBeNull();
  return [...firstSection!.querySelectorAll<HTMLElement>("[data-menu-preference]")].map((el) => el.dataset.menuPreference);
}

async function mountDialog(initialPreferences = DEFAULT_EDITOR_SETTINGS.tabMenuPreferences) {
  backend.loadEditorSettings.mockResolvedValue({ ...DEFAULT_EDITOR_SETTINGS, tabMenuPreferences: initialPreferences });
  const pinia = createPinia();
  const settings = useSettingsStore(pinia);
  await settings.initEditorSettings();
  const close = vi.fn();
  const app = createApp({ render: () => h(TabMenuPreferencesDialog, { open: true, vertical: false, "onUpdate:open": close }) });
  app.use(pinia);
  app.use(
    createI18n({
      legacy: false,
      locale: "en",
      missingWarn: false,
      fallbackWarn: false,
      messages: {
        en: {
          common: { cancel: "Cancel", save: "Save", processing: "Saving" },
          sidebarMenu: {
            primaryTab: "Primary actions",
            reset: "Reset",
            moveUp: "Move up {name}",
            moveDown: "Move down {name}",
            dragAction: "Reorder {name}",
            saveFailed: "Save failed: {message}",
          },
          contextMenu: {
            customizeTabMenuTitle: "Customize Tab Menu",
            menuPreferencesDescription: "Description",
            menuPreferencesSecondaryActions: "Secondary actions",
            menuPreferencesInGroup: "In submenu",
            menuPreferencesHidden: "Hidden",
            closeTab: "Close Tab",
            closeOtherTabs: "Close Other Tabs",
            closeLeftTabs: "Close Tabs to the Left",
            closeRightTabs: "Close Tabs to the Right",
            closeAllTabs: "Close All Tabs",
            pinTab: "Pin Tab",
          },
        },
      },
    }),
  );
  const host = document.createElement("div");
  document.body.append(host);
  app.mount(host);
  apps.push(app);
  await flush();
  return { settings, close };
}

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  backend.saveEditorSettings.mockResolvedValue(undefined);
});

afterEach(async () => {
  for (const app of apps.splice(0)) app.unmount();
  await flush();
  document.body.innerHTML = "";
});

describe("TabMenuPreferencesDialog", () => {
  it("allows promoting Close All Tabs to primary actions, moving it below Close Tabs to the Right, and saving", async () => {
    const { settings, close } = await mountDialog({
      placements: { closeOthers: "top", closeBefore: "top", closeAfter: "top" },
      order: ["rename", "duplicate", "suffix", "copyName", "openInNewWindow", "close", "closeOthers", "closeBefore", "closeAfter", "pin"],
    });

    // Close Tab remains fixed in primary actions; Close All Tabs is configurable.
    expect(selectFor("close")).toBeNull();
    const closeAllSelect = selectFor("closeAll");
    expect(closeAllSelect).not.toBeNull();
    expect(closeAllSelect!.value).toBe("group");

    // Promote Close All Tabs to primary actions.
    closeAllSelect!.value = "top";
    closeAllSelect!.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    expect(primaryOrder()).toContain("closeAll");
    expect(row("closeAll").querySelector('button[draggable="true"]')).not.toBeNull();

    // Drag Close All Tabs onto Pin Tab (which sits right below Close Tabs to the Right).
    button("Reorder Close All Tabs").dispatchEvent(new Event("dragstart", { bubbles: true, cancelable: true }));
    row("pin").dispatchEvent(new Event("dragover", { bubbles: true, cancelable: true }));
    row("pin").dispatchEvent(new Event("drop", { bubbles: true, cancelable: true }));
    await flush();

    const orderAfterDrag = primaryOrder();
    expect(orderAfterDrag.indexOf("closeAll")).toBe(orderAfterDrag.indexOf("closeAfter") + 1);

    // Move up and back down via arrow buttons to verify arrow reordering works on Close All Tabs too.
    button("Move up Close All Tabs").click();
    await flush();
    expect(primaryOrder().indexOf("closeAll")).toBe(primaryOrder().indexOf("closeAfter") - 1);

    button("Move down Close All Tabs").click();
    await flush();
    expect(primaryOrder().indexOf("closeAll")).toBe(primaryOrder().indexOf("closeAfter") + 1);

    button("Save").click();
    await flush();

    expect(settings.editorSettings.tabMenuPreferences.placements.closeAll).toBe("top");
    const savedOrder = settings.editorSettings.tabMenuPreferences.order;
    expect(savedOrder.indexOf("closeAll")).toBe(savedOrder.indexOf("closeAfter") + 1);
    expect(close).toHaveBeenCalledWith(false);
  });

  it("resets Close All Tabs back to its submenu default and discards changes on cancel", async () => {
    const { settings, close } = await mountDialog({
      placements: { closeAll: "top" },
      order: ["close", "closeAll"],
    });

    expect(primaryOrder()).toContain("closeAll");
    button("Reset").click();
    await flush();

    expect(primaryOrder()).not.toContain("closeAll");
    expect(selectFor("closeAll")?.value).toBe("group");

    button("Cancel").click();
    await flush();

    expect(settings.editorSettings.tabMenuPreferences.placements.closeAll).toBe("top");
    expect(backend.saveEditorSettings).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledWith(false);
  });
});
