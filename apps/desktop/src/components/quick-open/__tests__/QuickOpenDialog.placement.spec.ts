// @vitest-environment happy-dom

import { createApp, h, nextTick, reactive, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  select: vi.fn(),
  updateOpen: vi.fn(),
  toast: vi.fn(),
  folders: [] as string[],
  listFiles: vi.fn(),
  globalSearch: vi.fn(),
  connections: [] as any[],
  treeNodes: [] as any[],
  activeConnectionId: undefined as string | undefined,
  connectedIds: new Set<string>(),
  commands: [] as any[],
  savedSqlFiles: [] as Array<{ id: string; name: string; connectionId: string; folderId: string }>,
  pluginOpen: vi.fn(),
  matchMode: "precise" as "precise" | "enhanced",
  showQuickFilters: true,
  indexColumns: true,
  indexMaxItems: 50_000,
  itemTypes: { connection: true, database: true, schema: true, table: true, view: true, routine: true, column: true, file: true, content: true, command: true },
  saveMatchMode: vi.fn(),
  saveShowQuickFilters: vi.fn(),
  saveItemTypes: vi.fn(),
  saveIndexColumns: vi.fn(),
  saveIndexMaxItems: vi.fn(),
  saveExtensions: vi.fn(),
  resetSettings: vi.fn(),
  ensureConnected: vi.fn(),
  loadDatabases: vi.fn(),
  loadTreeNodeChildren: vi.fn(),
  loadAllObjectGroupChildren: vi.fn(),
  getConfig: vi.fn(),
  saveSchemaCache: vi.fn(),
  loadSchemaCache: vi.fn(),
  deleteSchemaCachePrefix: vi.fn(),
}));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    connections: mocks.connections,
    treeNodes: mocks.treeNodes,
    activeConnectionId: mocks.activeConnectionId,
    connectedIds: mocks.connectedIds,
    ensureConnected: mocks.ensureConnected,
    loadDatabases: mocks.loadDatabases,
    loadTreeNodeChildren: mocks.loadTreeNodeChildren,
    loadAllObjectGroupChildren: mocks.loadAllObjectGroupChildren,
    getConfig: mocks.getConfig,
    listCompletionObjects: async () => [],
  }),
}));
vi.mock("@/stores/savedSqlStore", () => ({ useSavedSqlStore: () => ({ allFiles: mocks.savedSqlFiles, getFile: (id: string) => mocks.savedSqlFiles.find((file) => file.id === id) }) }));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: { shortcuts: {}, fontSize: 13, fontFamily: "monospace", theme: "app" } }) }));
vi.mock("@/composables/useTheme", () => ({ useTheme: () => ({ isDark: { value: false }, themePalette: { value: "pearl" } }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/lib/editor/editorThemes", () => ({ editorFontTheme: () => [], loadEditorTheme: async () => [] }));
vi.mock("@/lib/backend/safeStorage", () => ({ safeLocalStorageGet: () => null, safeLocalStorageSet: vi.fn() }));
vi.mock("@/components/plugins/PluginIcon.vue", () => ({ default: { render: () => null } }));
vi.mock("@/lib/plugins/pluginCommandPalette", async () => {
  const { ref } = await import("vue");
  return { usePluginCommandPalette: () => ({ items: ref(mocks.commands), refresh: vi.fn(), open: mocks.pluginOpen }) };
});
vi.mock("@/lib/sqlFile/sqlFileFolders", async () => {
  const { ref } = await import("vue");
  return { getSqlFileFolderPaths: () => mocks.folders, getSqlFileFilter: () => "*.sql", sqlFileFoldersVersion: ref(0) };
});
vi.mock("@/lib/globalSearch/globalSearchSettings", async () => {
  const { ref } = await import("vue");
  return {
    DEFAULT_GLOBAL_SEARCH_ITEM_TYPES: { connection: true, database: true, schema: true, table: true, view: true, routine: true, column: true, file: true, content: true, command: true },
    GLOBAL_SEARCH_INDEX_MAX_ITEMS_PRESETS: [10_000, 25_000, 50_000, 100_000],
    composeGlobalSearchRoots: () => ["/sql"],
    getGlobalSearchRoots: () => ["/sql"],
    getGlobalSearchExtensions: () => ["sql"],
    getGlobalSearchMatchMode: () => mocks.matchMode,
    getGlobalSearchShowQuickFilters: () => mocks.showQuickFilters,
    getGlobalSearchItemTypes: () => mocks.itemTypes,
    getGlobalSearchIndexColumns: () => mocks.indexColumns,
    getGlobalSearchIndexMaxItems: () => mocks.indexMaxItems,
    globalSearchSettingsVersion: ref(0),
    saveGlobalSearchRoots: vi.fn(),
    saveGlobalSearchExtensions: mocks.saveExtensions,
    saveGlobalSearchMatchMode: mocks.saveMatchMode,
    saveGlobalSearchShowQuickFilters: mocks.saveShowQuickFilters,
    saveGlobalSearchItemTypes: mocks.saveItemTypes,
    saveGlobalSearchIndexColumns: mocks.saveIndexColumns,
    saveGlobalSearchIndexMaxItems: mocks.saveIndexMaxItems,
    resetGlobalSearchSettings: mocks.resetSettings,
  };
});
vi.mock("@/lib/backend/api", () => ({
  listPlugins: async () => [],
  listTables: async () => [],
  saveSchemaCache: mocks.saveSchemaCache,
  loadSchemaCache: mocks.loadSchemaCache,
  deleteSchemaCachePrefix: mocks.deleteSchemaCachePrefix,
  listSqlFilesInFolder: mocks.listFiles,
  readExternalSqlFileSnapshot: async () => ({ content: "", version: { contentHash: "original", modifiedNs: "1", sizeBytes: 0 }, encoding: "utf8" }),
  writeExternalSqlFile: vi.fn(),
  globalSearch: (...args: unknown[]) => mocks.globalSearch(...args),
}));

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import QuickOpenDialog from "../QuickOpenDialog.vue";
import i18n from "@/i18n";
import { setQuickOpenScopeIds } from "@/lib/quickOpen/quickOpenScope";

let app: App;
let host: HTMLElement;

/** happy-dom lays nothing out, so the placement is locked on the classes and variables that produce it. */
function paintedDialog() {
  const positioner = document.body.querySelector<HTMLElement>('[data-slot="dialog-positioner"]')!;
  const content = positioner.querySelector<HTMLElement>('[data-slot="dialog-content"]')!;
  // The content also holds the hidden description and the close button; the workspace is the pane that carries the theme.
  const workspace = [...content.children].find((child) => child.classList.contains("bg-background")) as HTMLElement;
  expect(workspace, "search workspace").toBeDefined();
  const squashed = (value: string) => value.replace(/\s+/g, "");
  return { positioner, content, workspace, squashed };
}

async function mountSearch(props: Record<string, unknown>) {
  host = document.createElement("div");
  document.body.appendChild(host);
  const state = reactive({ open: false, onSelect: mocks.select, "onUpdate:open": mocks.updateOpen, ...props });
  app = createApp({ render: () => h(QuickOpenDialog, state) });
  app.use(i18n);
  app.mount(host);
  state.open = true;
  await vi.waitFor(() => expect(document.body.querySelector('[data-slot="dialog-positioner"]')).not.toBeNull());
  await vi.waitFor(() => expect(document.body.querySelector('[data-slot="dialog-content"] input')).not.toBeNull());
  return state;
}

async function type(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
}

beforeEach(() => {
  setQuickOpenScopeIds([]);
  mocks.commands = [];
  mocks.savedSqlFiles = [];
  mocks.folders = [];
  mocks.connections = [];
  mocks.treeNodes = [];
  mocks.activeConnectionId = undefined;
  mocks.connectedIds = new Set();
  mocks.ensureConnected.mockReset().mockResolvedValue(undefined);
  mocks.loadDatabases.mockReset().mockResolvedValue(undefined);
  mocks.loadTreeNodeChildren.mockReset().mockResolvedValue(undefined);
  mocks.loadAllObjectGroupChildren.mockReset().mockResolvedValue(undefined);
  mocks.getConfig.mockReset().mockImplementation((id: string) => mocks.connections.find((connection) => connection.id === id));
  mocks.saveSchemaCache.mockReset().mockResolvedValue(undefined);
  mocks.loadSchemaCache.mockReset().mockResolvedValue(null);
  mocks.deleteSchemaCachePrefix.mockReset().mockResolvedValue(undefined);
  mocks.listFiles.mockReset().mockResolvedValue([]);
  mocks.globalSearch.mockReset().mockResolvedValue({ matches: [], errors: [] });
  mocks.matchMode = "precise";
  mocks.showQuickFilters = true;
  mocks.indexColumns = true;
  mocks.indexMaxItems = 50_000;
  mocks.itemTypes = { connection: true, database: true, schema: true, table: true, view: true, routine: true, column: true, file: true, content: true, command: true };
  localStorage.clear();
  // The search dialog renders through the real dialog here, which reminds about a missing
  // DialogTitle. That is not what this file checks.
  const warn = console.warn;
  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("requires a `DialogTitle`")) return;
    warn(...args);
  });
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
});
afterEach(() => {
  app?.unmount();
  setQuickOpenScopeIds([]);
  host?.remove();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("quick open placement", () => {
  it("centers a dialog unless it asks for another anchor", async () => {
    // The shared dialog is centered; that is what made the search box jump in the first place.
    app = createApp({ render: () => h(Dialog, { open: true }, { default: () => [h(DialogTitle, () => "plain"), h(DialogContent, () => "plain")] }) });
    host = document.createElement("div");
    document.body.appendChild(host);
    app.mount(host);
    await vi.waitFor(() => expect(document.body.querySelector('[data-slot="dialog-positioner"]')).not.toBeNull());

    expect(document.body.querySelector('[data-slot="dialog-positioner"]')!.className).toContain("place-items-center");
  });

  it("pins the top edge of the search dialog, so the search box stays put while the results change", async () => {
    await mountSearch({});
    const { positioner, content, workspace, squashed } = paintedDialog();

    expect(positioner.className).not.toContain("place-items-center");
    expect(positioner.className).toContain("place-items-start");
    expect(positioner.className).toContain("justify-items-center");

    // One offset serves the positioner above the box and the room left for the box below it.
    const topOffset = squashed(content.style.getPropertyValue("--quick-open-top"));
    expect(topOffset).toBe("max(24px,calc((var(--dbx-viewport-height)-720px)/2))");
    // Tailwind only emits arbitrary values it can read statically, so the class spells the offset out.
    expect(positioner.className).toContain(`pt-[${topOffset}]`);
    expect(content.style.maxHeight).toBe("");
    expect(content.className).toContain("max-h-[calc(var(--dbx-viewport-height)-2rem)]");
    expect(squashed(content.style.getPropertyValue("--quick-open-max-height"))).toBe(`calc(var(--dbx-viewport-height)-${topOffset}-24px)`);
    expect(workspace.className).toContain("max-h-[var(--quick-open-max-height)]");
    expect(workspace.className).not.toContain("lg:h-[var(--quick-open-max-height)]");
  });

  it("keeps the same bottom limit when the settings panel or the content matches take a fixed height", async () => {
    await mountSearch({ initialContentMode: true });
    const input = document.body.querySelector<HTMLInputElement>('[data-slot="dialog-content"] input')!;
    await type(input, "needle");
    let painted = paintedDialog();
    expect(painted.workspace.className).toContain("max-h-[var(--quick-open-max-height)]");
    // Nothing matched yet: the dialog is still only as tall as its contents.
    expect(painted.workspace.className).not.toContain("lg:h-[var(--quick-open-max-height)]");
    expect(painted.content.className).not.toContain("h-[min(660px,var(--quick-open-max-height))]");

    // Content matches take the whole height below the top edge.
    mocks.globalSearch.mockResolvedValue({
      matches: [{ path: "/sql/first.sql", fileName: "first.sql", line: 2, column: 8, lineText: "SELECT needle;", matchText: "needle" }],
      errors: [],
    });
    await type(input, "needle!");
    await vi.waitFor(() => expect(document.body.querySelectorAll('[data-slot="dialog-content"] [data-selected]')).toHaveLength(1));
    painted = paintedDialog();
    expect(painted.workspace.className).toContain("lg:h-[var(--quick-open-max-height)]");
    expect(painted.content.className).not.toContain("h-[min(660px,var(--quick-open-max-height))]");

    // The settings panel shares the limit, so it shrinks with a short viewport.
    document.body.querySelector<HTMLButtonElement>('[data-slot="dialog-content"] button[title="Search settings"]')!.click();
    await vi.waitFor(() => expect(paintedDialog().content.className).toContain("h-[min(660px,var(--quick-open-max-height))]"));
    painted = paintedDialog();
    expect(painted.workspace.className).toContain("h-full");
    expect(painted.workspace.className).not.toContain("max-h-[var(--quick-open-max-height)]");
  });
});
