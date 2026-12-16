// @vitest-environment happy-dom
import * as Vue from "vue";
import { createApp, defineComponent, h, nextTick, ref, shallowRef, watch, type App, type RenderFunction } from "vue";
import { compileTemplate } from "vue/compiler-sfc";
import { afterEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { AlertTriangle, X } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import SettingsRow from "@/components/ui/SettingsRow.vue";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import McpCapabilityBrowser from "@/components/settings/McpCapabilityBrowser.vue";
import McpPluginToolsModeSetting from "@/components/settings/McpPluginToolsModeSetting.vue";
import { initialMcpCapabilityBrowserState, type McpCapabilityNavigator } from "@/lib/mcp/mcpCapabilitySearch";
import type { McpToolCatalog } from "@/types/mcpCatalog";
import dialogSource from "../EditorSettingsDialog.vue?raw";

import { findSettingsSearchHighlightTarget } from "@/lib/settings/settingsSearchHighlight";
import { SETTINGS_SEARCH_DEFINITIONS, resolveSettingsSearchEntries, type SettingsSearchEntry } from "@/lib/settings/settingsSearch";

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

// Only replace the portal/focus-trap boundary. The capability browser, tool
// panel, expansion controls and advanced slot below are production components.
vi.mock("@/components/ui/dialog", async () => {
  const { defineComponent, h } = await import("vue");
  const passthrough = (tag: string) =>
    defineComponent({
      setup:
        (_props, { attrs, slots }) =>
        () =>
          h(tag, attrs, slots.default?.()),
    });
  return {
    Dialog: defineComponent({
      props: { open: Boolean },
      emits: ["update:open"],
      setup:
        (props, { slots, emit }) =>
        () =>
          props.open ? h("div", [...(slots.default?.() ?? []), h("button", { "data-dialog-dismiss": "", onClick: () => emit("update:open", false) })]) : null,
    }),
    DialogContent: passthrough("div"),
    DialogDescription: passthrough("p"),
    DialogHeader: passthrough("div"),
    DialogTitle: passthrough("h2"),
  };
});

const navigationTools = [
  ["sql.query", "dbx_execute_query", "database"],
  ["redis", "dbx_execute_redis_command", "database"],
  ["nacos.config", "dbx_nacos_get_config", "nacos"],
  ["consul.kv", "dbx_consul_kv_get", "consul"],
  ["mq", "dbx_peek_messages", "mq"],
  ["salesforce", "dbx_salesforce_current_user", "salesforce"],
  ["core.discovery", "dbx_list_connections", "dbx"],
] as const;

const catalog: McpToolCatalog = {
  toolsets: navigationTools.map(([id, name]) => ({
    id,
    provider: `builtin:${id.split(".")[0]}`,
    resourceKinds: [],
    scopeKinds: [],
    tools: [{ name, access: "read", accessMode: "static", coverageKind: "none", databaseTypes: [], description: `Description for ${name}`, parameters: [] }],
  })),
};

// Compile the real settings template fragment, including the component ref,
// model binding and advanced input. This avoids a duplicate placeholder UI.
const browserStart = dialogSource.indexOf("<McpCapabilityBrowser\n");
const browserEnd = dialogSource.indexOf("</McpCapabilityBrowser>", browserStart);
const compiledBrowser = compileTemplate({
  source: dialogSource.slice(browserStart, browserEnd + "</McpCapabilityBrowser>".length),
  filename: "EditorSettingsDialog.vue",
  id: "settings-navigation",
});
if (browserStart < 0 || browserEnd < 0 || compiledBrowser.errors.length) throw new Error("Could not compile the settings capability browser");
const browserExports = {} as { render: RenderFunction };
new Function("require", "exports", ts.transpileModule(compiledBrowser.code, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)((name: string) => {
  if (name === "vue") return Vue;
  throw new Error(`Unexpected template dependency: ${name}`);
}, browserExports);

const apps: App[] = [];
afterEach(() => {
  apps.splice(0).forEach((app) => app.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// Compile the real navigation functions; rendering only the relevant views avoids booting
// database services. Unexpected saves or other business calls fail as unresolved bindings.
function navigationHarness(initialCategory = "appearance") {
  const mutatePolicy = vi.fn();
  const savePlugin = vi.fn();
  const state = {
    appearanceSettingsTheme: ref("display"),
    editorSettingsTheme: ref("display"),
    navigationSettingsTheme: ref("opening"),
    dataSettingsTheme: ref("paging"),
    settingsVisible: ref(true),
    activeSettingsTab: ref(initialCategory),
    pendingSettingsSearchNavigation: shallowRef<{ result: SettingsSearchEntry; delivered: boolean } | null>(null),
    syncMethodTab: ref("webdav"),
    mcpManagementTab: ref("access"),
    mcpTransportTab: ref("stdio"),
    formatterMode: ref("form"),
    formatterTheme: ref("casing"),
    aiSettingsTheme: ref("models"),
    shortcutSearchQuery: ref(""),
    aiConfigListMode: ref("list"),
    settingsSearchQuery: ref("query"),
    settingsSearchOpen: ref(true),
    settingsSearchActiveIndex: ref(0),
    settingsContentScrollRef: ref<HTMLElement | null>(null),
    highlightedSettingsSearchTargetId: ref(""),
    mcpCapabilityBrowserState: ref(initialMcpCapabilityBrowserState()),
    mcpCapabilityBrowserRef: ref<McpCapabilityNavigator>(),
    mcpToolCatalog: ref<McpToolCatalog | null>(catalog),
    mcpToolCatalogLoading: ref(false),
    mcpToolCatalogError: ref(""),
  };
  const Browser = defineComponent({
    components: { McpCapabilityBrowser, McpPluginToolsModeSetting, Button, Input, AlertTriangle, X },
    setup: () => ({
      ...state,
      t: (key: string) => key,
      mcpAllowedToolNames: [],
      mcpPolicyBaseline: { allowedToolNames: [] },
      mcpPolicyDraft: { pluginToolsMode: "flat" },
      mcpCoverageConnections: [],
      mcpPolicyControlsDisabled: false,
      mcpCatalogControlsDisabled: false,
      mcpPluginViews: [],
      mcpPluginViewsLoading: false,
      mcpPluginViewsError: "",
      mcpPluginSavingIds: new Set<string>(),
      isWeb: false,
      mcpPluginToolsBlockedByAllowlist: false,
      mcpPluginAllowlistPending: false,
      mcpCustomToolEntries: [],
      mcpCustomToolInput: ref(""),
      applyMcpToolset: mutatePolicy,
      persistMcpPluginGrant: savePlugin,
      onMcpToolsetAllowedChange: mutatePolicy,
      onMcpToolAllowedChange: mutatePolicy,
      onMcpCategoryAllowedChange: mutatePolicy,
      onMcpAllowPluginTools: mutatePolicy,
      stageMcpPolicy: mutatePolicy,
      onMcpCustomToolAdd: mutatePolicy,
      onMcpCustomToolRemove: mutatePolicy,
      ensureMcpToolCatalog: vi.fn(),
      loadMcpPluginViews: vi.fn(),
    }),
    render: browserExports.render,
  });
  const start = dialogSource.indexOf("function applySettingsSearchRoute(");
  const end = dialogSource.indexOf("function onSettingsSearchKeydown(", start);
  const highlightStateStart = dialogSource.indexOf("let highlightedSettingsSearchElement:");
  const highlightStateEnd = dialogSource.indexOf("let pendingSettingsSearchResult:", highlightStateStart);
  const highlightConfigStart = dialogSource.indexOf("let settingsSearchHighlightTimer:", highlightStateEnd);
  const highlightConfigEnd = dialogSource.indexOf("const settingsSearchCategoryLabels", highlightConfigStart);
  const clearHighlightStart = dialogSource.indexOf("function clearSettingsSearchHighlight(");
  const clearHighlightEnd = dialogSource.indexOf("function resetSettingsSearchState(", clearHighlightStart);
  const watcherStart = dialogSource.indexOf("  const result = pendingSettingsSearchResult;", dialogSource.indexOf("watch(activeSettingsTab,"));
  const watcherEnd = dialogSource.indexOf("\n});", watcherStart);
  expect(start).toBeGreaterThan(0);
  expect(highlightStateStart).toBeGreaterThan(0);
  expect(highlightStateEnd).toBeGreaterThan(highlightStateStart);
  expect(highlightConfigStart).toBeGreaterThan(highlightStateEnd);
  expect(highlightConfigEnd).toBeGreaterThan(highlightConfigStart);
  expect(clearHighlightStart).toBeGreaterThan(0);
  expect(clearHighlightEnd).toBeGreaterThan(clearHighlightStart);
  expect(watcherStart).toBeGreaterThan(0);
  // Keep highlight state, classes and cleanup in sync with the component rather
  // than replacing cleanup with a stub that could hide styling regressions.
  const code = ts.transpileModule(
    `
    let pendingSettingsSearchResult = null;
    ${dialogSource.slice(highlightStateStart, highlightStateEnd)}
    ${dialogSource.slice(highlightConfigStart, highlightConfigEnd)}
    ${dialogSource.slice(clearHighlightStart, clearHighlightEnd)}
    ${dialogSource.slice(start, end)}
    watchSettingsSearchNavigation();
    watch(activeSettingsTab, async () => { ${dialogSource.slice(watcherStart, watcherEnd)} });
    return { selectSettingsSearchResult };
  `,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } },
  ).outputText;
  const factory = new Function(...Object.keys(state), "nextTick", "watch", "findSettingsSearchHighlightTarget", code);
  let api!: {
    selectSettingsSearchResult: (entry: SettingsSearchEntry) => Promise<void>;
  };
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp({
    setup() {
      // Register the production watchers in the app scope so unmount cleans up
      // pending navigation and DOM observers as it does in the settings dialog.
      api = factory(...Object.values(state), nextTick, watch, findSettingsSearchHighlightTarget);
      return () =>
        state.settingsVisible.value
          ? h("div", { ref: state.settingsContentScrollRef }, [
              state.activeSettingsTab.value === "mcp"
                ? h(
                    Tabs,
                    {
                      modelValue: state.mcpManagementTab.value,
                      "onUpdate:modelValue": (value) => {
                        state.mcpManagementTab.value = String(value);
                      },
                    },
                    {
                      default: () => [
                        h(TabsList, {}, { default: () => ["access", "permissions", "capabilities"].map((value) => h(TabsTrigger, { value }, { default: () => value })) }),
                        h(TabsContent, { value: "access" }, { default: () => h("section", { "data-settings-search-id": `mcp-${state.mcpTransportTab.value}` }, "Transport") }),
                        h(
                          TabsContent,
                          { value: "permissions" },
                          {
                            default: () => ["overrides", "connections", "call-safety"].map((id) => h("section", { "data-settings-search-id": `mcp-${id}` }, `Empty ${id}`)),
                          },
                        ),
                        h(TabsContent, { value: "capabilities", "data-settings-search-id": "mcp-capabilities" }, { default: () => h(Browser) }),
                      ],
                    },
                  )
                : state.activeSettingsTab.value === "appearance"
                  ? h(
                      Tabs,
                      { modelValue: state.appearanceSettingsTheme.value },
                      {
                        default: () => [
                          h(TabsContent, { value: "display" }, { default: () => h("section", { "data-settings-search-id": "appearance-settings" }, "Settings") }),
                          h(
                            TabsContent,
                            { value: "tabs" },
                            {
                              default: () => [h(SettingsRow, { label: "Duplicate", "data-settings-search-id": "appearance-tab-layout" }), h(SettingsRow, { label: "Duplicate", "data-settings-search-id": "appearance-tab-group", class: "rounded-md" })],
                            },
                          ),
                        ],
                      },
                    )
                  : h("section", { "data-settings-search-id": "redis-key-templates" }, "Settings"),
            ])
          : null;
    },
  });
  app.mount(root);
  apps.push(app);
  return { ...state, ...api, root, mutatePolicy, savePlugin };
}

function entry(category: SettingsSearchEntry["category"], targetId: string, route?: SettingsSearchEntry["route"]): SettingsSearchEntry {
  return { id: targetId, targetId, category, title: "Absent title uses stable group", description: "", categoryLabel: category, route };
}

async function flush() {
  await nextTick();
  await nextTick();
  await nextTick();
  await nextTick();
  await nextTick();
}

function indexedMcpEntry(id: string) {
  const definition = SETTINGS_SEARCH_DEFINITIONS.find((candidate) => candidate.id === id);
  if (!definition) throw new Error(`Missing settings entry: ${id}`);
  return resolveSettingsSearchEntries([definition], { isWeb: false, visibleCategories: new Set(["mcp"]) }, (key) => key, { mcp: "MCP" } as Record<SettingsSearchEntry["category"], string>)[0]!;
}

describe("settings search navigation", () => {
  it("waits through catalog loading and failure, then reveals the requested tool after recovery", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    const harness = navigationHarness();
    harness.mcpToolCatalog.value = null;
    harness.mcpToolCatalogLoading.value = true;
    await harness.selectSettingsSearchResult(indexedMcpEntry("mcp-tool-dbx_nacos_get_config"));
    await flush();
    expect(harness.root.querySelector("[data-mcp-toolset-detail]")).toBeNull();
    expect(harness.root.querySelector(".settings-search-highlight-breathe")).toBeNull();
    harness.mcpToolCatalogLoading.value = false;
    harness.mcpToolCatalogError.value = "offline";
    await flush();
    expect(harness.root.textContent).toContain("settings.mcpCapabilitiesLoadFailed");
    expect(harness.root.querySelector("[data-mcp-toolset-detail]")).toBeNull();
    harness.mcpToolCatalog.value = catalog;
    harness.mcpToolCatalogError.value = "";
    await flush();
    const tool = harness.root.querySelector('[data-mcp-tool="dbx_nacos_get_config"]');
    expect(tool?.querySelector("[data-mcp-tool-detail]")).not.toBeNull();
    expect(tool?.classList.contains("settings-search-highlight-breathe")).toBe(true);
    expect(document.activeElement).toBe(tool);
    expect(harness.mutatePolicy).not.toHaveBeenCalled();
  });

  it("opens the appearance theme and focuses the exact row even when labels match", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    const harness = navigationHarness();
    const result = { ...entry("appearance", "appearance-tab-group", { appearanceTheme: "tabs" }), title: "Duplicate" };
    await harness.selectSettingsSearchResult(result);
    await flush();
    const target = harness.root.querySelector('[data-settings-search-id="appearance-tab-group"]');
    const other = harness.root.querySelector('[data-settings-search-id="appearance-tab-layout"]');
    expect(harness.appearanceSettingsTheme.value).toBe("tabs");
    expect(document.activeElement).toBe(target);
    expect(target?.classList.contains("settings-search-highlight-breathe")).toBe(true);
    expect(other?.classList.contains("settings-search-highlight-breathe")).toBe(false);
    await harness.selectSettingsSearchResult({ ...result, id: "appearance-tab-layout", targetId: "appearance-tab-layout" });
    await flush();
    expect(target?.classList.contains("rounded-md")).toBe(true);
    expect(target?.classList.contains("settings-search-highlight-breathe")).toBe(false);
  });
});
