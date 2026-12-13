// @vitest-environment happy-dom

import { createApp, defineComponent, h, inject, nextTick, provide, ref, type App, type Ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useConnectionStore } from "@/stores/connectionStore";
import { createNoopEditorToolbarActions, EDITOR_TOOLBAR_ACTIONS } from "@/components/layout/editorToolbarActions";
import type { ConnectionConfig } from "@/types/database";
import ObjectSourceDialog from "../ObjectSourceDialog.vue";

const mocks = vi.hoisted(() => ({
  getObjectSource: vi.fn(),
  buildEditableObjectSource: vi.fn(),
  executeQuery: vi.fn(),
  saveObjectSourceToLocalFile: vi.fn(),
}));

vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  getObjectSource: (...args: unknown[]) => mocks.getObjectSource(...args),
  buildEditableObjectSource: (...args: unknown[]) => mocks.buildEditableObjectSource(...args),
  executeQuery: (...args: unknown[]) => mocks.executeQuery(...args),
}));

vi.mock("@/lib/table/objectSourceExport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/table/objectSourceExport")>();
  return {
    ...actual,
    saveObjectSourceToLocalFile: (...args: unknown[]) => mocks.saveObjectSourceToLocalFile(...args),
  };
});

vi.mock("@/components/ui/dropdown-menu", () => {
  const OPEN_KEY = Symbol("dropdown-open");
  const DropdownMenu = defineComponent({
    setup(_, { slots }) {
      const open = ref(false);
      provide(OPEN_KEY, open);
      return () => h("div", slots.default?.());
    },
  });
  const DropdownMenuTrigger = defineComponent({
    setup(_, { slots }) {
      const open = inject<Ref<boolean>>(OPEN_KEY)!;
      return () => h("span", { onClick: () => (open.value = !open.value) }, slots.default?.());
    },
  });
  const DropdownMenuContent = defineComponent({
    setup(_, { slots }) {
      const open = inject<Ref<boolean>>(OPEN_KEY)!;
      return () => (open.value ? h("div", { role: "menu" }, slots.default?.()) : null);
    },
  });
  const DropdownMenuItem = defineComponent({
    props: { disabled: { type: Boolean, default: false } },
    emits: ["select"],
    setup(props, { slots, emit, attrs }) {
      const open = inject<Ref<boolean>>(OPEN_KEY)!;
      return () =>
        h(
          "button",
          {
            ...attrs,
            type: "button",
            role: "menuitem",
            disabled: props.disabled,
            onClick: () => {
              if (props.disabled) return;
              open.value = false;
              emit("select");
            },
          },
          slots.default?.(),
        );
    },
  });
  return { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem };
});

const mountedApps: Array<{ app: App; host: HTMLElement }> = [];

afterEach(() => {
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
  vi.restoreAllMocks();
  for (const mock of Object.values(mocks)) mock.mockReset();
});

describe("ObjectSourceDialog consolidated Save to... menu (#16586)", () => {
  it("exposes a single Save to... menu with Local File and SQL Library targets on read-only Dameng PACKAGE_BODY without touching the DB", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useConnectionStore();
    vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined as never);
    vi.spyOn(store, "getConfig").mockReturnValue({
      id: "dm-ro",
      name: "DM8 Prod Read-Only",
      db_type: "dameng",
      read_only: true,
      is_production: true,
    } as ConnectionConfig);

    const sourceBody = 'CREATE OR REPLACE PACKAGE BODY "APP"."PKG_ORDER" AS\n  PROCEDURE submit_order IS BEGIN NULL; END;\nEND "PKG_ORDER";';
    mocks.getObjectSource.mockResolvedValue({
      name: "PKG_ORDER",
      schema: "APP",
      object_type: "PACKAGE_BODY",
      source: sourceBody,
      editable: true,
    });
    mocks.buildEditableObjectSource.mockResolvedValue(sourceBody);
    mocks.saveObjectSourceToLocalFile.mockResolvedValue("saved");

    const savePayloadToLibrary = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const app = createApp({
      render: () =>
        h(ObjectSourceDialog, {
          open: true,
          connectionId: "dm-ro",
          database: "DAMENG",
          schema: "APP",
          name: "PKG_ORDER",
          objectType: "PACKAGE_BODY",
          databaseType: "dameng",
          dialect: "postgres",
        }),
    });
    app.provide(EDITOR_TOOLBAR_ACTIONS, {
      ...createNoopEditorToolbarActions(),
      saveObjectSourcePayloadToLibrary: savePayloadToLibrary,
    });
    app.use(pinia);
    app.use(
      createI18n({
        legacy: false,
        locale: "en",
        messages: {
          en: {
            contextMenu: { editObject: "Edit Object", viewSource: "View Source" },
            common: { loading: "Loading...", close: "Close" },
            grid: { copy: "Copy" },
            structureEditor: { refresh: "Refresh" },
            savedSql: { saveTo: "Save to...", localFile: "Local File", sqlLibrary: "SQL Library", saved: "Saved" },
          },
        },
      }),
    );
    app.mount(host);
    mountedApps.push({ app, host });

    await vi.waitFor(() => {
      const saveToBtn = document.querySelector<HTMLButtonElement>('[data-test="object-source-save-to"]');
      expect(saveToBtn).not.toBeNull();
      expect(saveToBtn?.disabled).toBe(false);
    });

    const editBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.trim() === "Edit Object");
    expect(editBtn?.disabled).toBe(true);

    const saveToBtn = document.querySelector<HTMLButtonElement>('[data-test="object-source-save-to"]')!;
    expect(saveToBtn.textContent?.trim()).toBe("Save to...");
    expect(document.querySelector('[data-test="object-source-save-local"]')).toBeNull();
    expect(document.querySelector('[data-test="object-source-save-library"]')).toBeNull();

    // Open Save to... -> Local File
    saveToBtn.click();
    await nextTick();
    document.querySelector<HTMLButtonElement>('[data-test="object-source-save-local"]')!.click();
    await vi.waitFor(() => expect(mocks.saveObjectSourceToLocalFile).toHaveBeenCalledTimes(1));
    const localCall = mocks.saveObjectSourceToLocalFile.mock.calls[0]?.[0] as { connectionId: string; fileName: string; sql: string };
    expect(localCall.connectionId).toBe("dm-ro");
    expect(localCall.fileName).toBe("PKG_ORDER.body.sql");
    expect(localCall.sql).toContain("CREATE OR REPLACE PACKAGE BODY");
    expect(localCall.sql.endsWith("\n/")).toBe(true);

    // Reopen Save to... -> SQL Library
    saveToBtn.click();
    await nextTick();
    document.querySelector<HTMLButtonElement>('[data-test="object-source-save-library"]')!.click();
    expect(savePayloadToLibrary).toHaveBeenCalledTimes(1);
    expect(savePayloadToLibrary.mock.calls[0]?.[0]).toMatchObject({
      connectionId: "dm-ro",
      database: "DAMENG",
      schema: "APP",
      name: "PKG_ORDER",
      objectType: "PACKAGE_BODY",
      databaseType: "dameng",
    });
    expect(mocks.executeQuery).not.toHaveBeenCalled();
  });
});
