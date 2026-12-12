// @vitest-environment happy-dom

import { createApp, h, type App } from "vue";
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

const mountedApps: Array<{ app: App; host: HTMLElement }> = [];

afterEach(() => {
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
  vi.restoreAllMocks();
  for (const mock of Object.values(mocks)) mock.mockReset();
});

describe("ObjectSourceDialog local and SQL library export (#16586)", () => {
  it("keeps Save Locally and Save to SQL Library enabled on read-only Dameng PACKAGE_BODY without touching the DB", async () => {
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
            savedSql: { saveToFile: "Save Locally", saveToLibrary: "Save to SQL Library", saved: "Saved" },
          },
        },
      }),
    );
    app.mount(host);
    mountedApps.push({ app, host });

    await vi.waitFor(() => {
      const localBtn = document.querySelector<HTMLButtonElement>('[data-test="object-source-save-local"]');
      expect(localBtn).not.toBeNull();
      expect(localBtn?.disabled).toBe(false);
    });

    const editBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.trim() === "Edit Object");
    expect(editBtn?.disabled).toBe(true);

    const localBtn = document.querySelector<HTMLButtonElement>('[data-test="object-source-save-local"]')!;
    const libraryBtn = document.querySelector<HTMLButtonElement>('[data-test="object-source-save-library"]')!;
    expect(libraryBtn.disabled).toBe(false);

    localBtn.click();
    await vi.waitFor(() => expect(mocks.saveObjectSourceToLocalFile).toHaveBeenCalledTimes(1));
    const localCall = mocks.saveObjectSourceToLocalFile.mock.calls[0]?.[0] as { connectionId: string; fileName: string; sql: string };
    expect(localCall.connectionId).toBe("dm-ro");
    expect(localCall.fileName).toBe("PKG_ORDER.body.sql");
    expect(localCall.sql).toContain("CREATE OR REPLACE PACKAGE BODY");
    expect(localCall.sql.endsWith("\n/")).toBe(true);

    libraryBtn.click();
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
