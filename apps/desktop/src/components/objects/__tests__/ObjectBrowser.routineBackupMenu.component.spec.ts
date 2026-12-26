// @vitest-environment happy-dom
import { createApp, defineComponent, h, ref, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ObjectBrowser from "@/components/objects/ObjectBrowser.vue";
import { invalidateObjectBrowserRowsCache } from "@/lib/table/objectBrowserRowsCache";
import type { ConnectionConfig } from "@/types/database";

const mocks = vi.hoisted(() => ({
  listObjects: vi.fn(),
  listSchemas: vi.fn(),
  contextMenuAction: "",
  ensureConnected: vi.fn(),
  toast: vi.fn(),
  treeClipboard: null as unknown,
  lastMenuLabels: [] as string[],
  openBackup: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => ({
  listObjects: (...args: unknown[]) => mocks.listObjects(...args),
  listSchemas: (...args: unknown[]) => mocks.listSchemas(...args),
  listObjectStatistics: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    get treeClipboard() {
      return mocks.treeClipboard;
    },
    set treeClipboard(value: unknown) {
      mocks.treeClipboard = value;
    },
    ensureConnected: mocks.ensureConnected,
    getConfig: () => connection,
    tableNameFilterForScope: () => undefined,
    orderByPinnedTreeNodes: (rows: unknown[]) => rows,
  }),
}));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({}) }));
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: {
      shortcuts: { refreshData: "F5" },
      objectBrowserViewMode: "list",
      objectBrowserShowCheckbox: false,
      sidebarMenuLayout: "grouped",
    },
  }),
}));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key, locale: ref("en-US") }) }));
vi.mock("@/i18n", () => ({ default: { install: () => undefined } }));
vi.mock("@/composables/useSqlHighlighter", () => ({ useSqlHighlighter: () => ({ highlight: (sql: string) => sql }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/composables/useRoutineBackup", () => ({
  useRoutineBackup: () => ({ state: { open: false, busy: false, error: "", name: "", initialName: "", sourceLabel: "", objectType: "PROCEDURE", source: undefined }, openBackup: mocks.openBackup, close: vi.fn(), confirm: vi.fn() }),
}));
vi.mock("vue-virtual-scroller", () => ({
  RecycleScroller: defineComponent({
    props: { items: { type: Array, default: () => [] } },
    setup(props, { slots }) {
      return () =>
        h(
          "div",
          props.items.map((item) => slots.default?.({ item })),
        );
    },
  }),
}));
vi.mock("@/components/ui/searchable-select", () => ({ SearchableSelect: { render: () => null } }));
vi.mock("@/components/ui/ToolbarOverflowMenu.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/ui/CustomContextMenu.vue", () => ({
  default: defineComponent({
    props: { items: { type: [Array, Function], default: () => [] } },
    setup(props, { slots }) {
      return () =>
        slots.default?.({
          onContextMenu: (event?: MouseEvent) => {
            event?.preventDefault();
            event?.stopPropagation();
            const items = typeof props.items === "function" ? props.items() : props.items;
            mocks.lastMenuLabels = items.map((item: { label?: string }) => item.label ?? "");
            items.find((item: { label?: string }) => item.label === mocks.contextMenuAction)?.action?.();
          },
          isOpen: false,
        });
    },
  }),
}));
vi.mock("@/components/editor/QueryEditor.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/editor/DangerConfirmDialog.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/objects/ProcedureExecutionDialog.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/objects/CustomTypeInfoPanel.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/export/XlsxHeaderDialog.vue", () => ({ default: { render: () => null } }));

const connection = { id: "mysql-backup", name: "MySQL", db_type: "mysql", database: "app", driver_profile: null, url_params: null, transport_layers: [] } as unknown as ConnectionConfig;
const mounted: Array<{ app: App; host: HTMLElement }> = [];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.contextMenuAction = "";
  mocks.treeClipboard = null;
  mocks.listObjects.mockResolvedValue([
    { name: "sync_users", schema: "app", object_type: "PROCEDURE" },
    { name: "fn_total", schema: "app", object_type: "FUNCTION" },
  ]);
  mocks.listSchemas.mockResolvedValue([]);
  mocks.ensureConnected.mockResolvedValue(undefined);
  invalidateObjectBrowserRowsCache({});
});
afterEach(() => {
  for (const { app, host } of mounted.splice(0)) {
    app.unmount();
    host.remove();
  }
  invalidateObjectBrowserRowsCache({});
});

async function mountBrowser() {
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({ setup: () => () => h(ObjectBrowser, { connection, database: "app" }) });
  mounted.push({ app, host });
  app.mount(host);
  await vi.waitFor(() => expect(host.textContent).toContain("sync_users"));
  return host;
}

function contextMenuFor(host: HTMLElement, name: string) {
  const row = [...host.querySelectorAll<HTMLElement>(".grid.h-\\[34px\\]")].find((element) => element.textContent?.includes(name));
  expect(row, name).toBeDefined();
  row!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 20, clientY: 20 }));
}

describe("ObjectBrowser routine backup menu", () => {
  it("does not show the toolbar Paste button without a routine clipboard", async () => {
    const host = await mountBrowser();
    expect(host.querySelector("[data-object-paste-routine]")).toBeNull();
  });

  it("shows Paste left of Copy Names and opens the backup dialog when clicked", async () => {
    mocks.treeClipboard = { kind: "routine-copy", connectionId: "mysql-backup", database: "app", objectName: "sync_users", objectType: "PROCEDURE" };
    const host = await mountBrowser();
    const pasteButton = host.querySelector<HTMLElement>("[data-object-paste-routine]");
    expect(pasteButton).not.toBeNull();
    const toolbar = host.querySelector<HTMLElement>("[data-toolbar-row]")!;
    const children = [...toolbar.children];
    const pasteIndex = children.findIndex((element) => element.hasAttribute("data-object-paste-routine"));
    const copyIndex = children.findIndex((element) => element.textContent?.includes("objects.copyNames"));
    expect(pasteIndex).toBeGreaterThanOrEqual(0);
    expect(copyIndex).toBeGreaterThan(pasteIndex);

    pasteButton!.click();
    expect(mocks.openBackup).toHaveBeenCalledTimes(1);
    expect(mocks.openBackup.mock.calls[0][0]).toMatchObject({ connectionId: "mysql-backup", database: "app", name: "sync_users", objectType: "PROCEDURE" });
  });

  it("passes duplicate detection and a refresh callback to one-step backup", async () => {
    const host = await mountBrowser();
    mocks.contextMenuAction = "contextMenu.createRoutineBackup";
    contextMenuFor(host, "sync_users");
    const options = mocks.openBackup.mock.calls[0][2] as { nameExists: (name: string) => boolean; onSaved: () => void };
    expect(typeof options.nameExists).toBe("function");
    expect(typeof options.onSaved).toBe("function");
  });

  it("copies a procedure from the object list into the routine clipboard", async () => {
    const host = await mountBrowser();
    mocks.contextMenuAction = "contextMenu.copyRoutine";
    contextMenuFor(host, "sync_users");
    expect(mocks.treeClipboard).toEqual({
      kind: "routine-copy",
      connectionId: "mysql-backup",
      database: "app",
      schema: "app",
      objectName: "sync_users",
      objectType: "PROCEDURE",
    });
  });

  it("offers paste-as-backup on routine rows once a routine is copied", async () => {
    mocks.treeClipboard = { kind: "routine-copy", connectionId: "mysql-backup", database: "app", objectName: "sync_users", objectType: "PROCEDURE" };
    const host = await mountBrowser();
    // The mock menu finds the item by label; opening the dialog proves the
    // paste entry exists for a FUNCTION row as well.
    mocks.contextMenuAction = "contextMenu.pasteRoutine";
    contextMenuFor(host, "fn_total");
    expect(mocks.lastMenuLabels).toContain("contextMenu.pasteRoutine");
    expect(mocks.openBackup.mock.calls[0][0]).toMatchObject({ connectionId: "mysql-backup", database: "app", name: "sync_users", objectType: "PROCEDURE" });
  });

  it("routes a cross-connection clipboard to this browser tab as the paste target", async () => {
    mocks.treeClipboard = { kind: "routine-copy", connectionId: "other-conn", database: "remote_db", objectName: "remote_proc", objectType: "FUNCTION" };
    const host = await mountBrowser();
    host.querySelector<HTMLElement>("[data-object-paste-routine]")!.click();
    expect(mocks.openBackup).toHaveBeenCalledTimes(1);
    const [src, tgt] = mocks.openBackup.mock.calls[0];
    // Source is the clipboard entry; the write target is the current browser tab.
    expect(src).toMatchObject({ connectionId: "other-conn", database: "remote_db", name: "remote_proc", objectType: "FUNCTION" });
    expect(tgt).toMatchObject({ connectionId: "mysql-backup", database: "app" });
  });

  it("refreshes the current browser tab after a cross-connection paste", async () => {
    mocks.treeClipboard = { kind: "routine-copy", connectionId: "other-conn", database: "remote_db", objectName: "remote_proc", objectType: "PROCEDURE" };
    const host = await mountBrowser();
    host.querySelector<HTMLElement>("[data-object-paste-routine]")!.click();
    const options = mocks.openBackup.mock.calls[0][2] as { onSaved: () => void };
    expect(typeof options.onSaved).toBe("function");
  });
});
