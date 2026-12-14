// @vitest-environment happy-dom

import { createApp, nextTick, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vue-i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock("@lucide/vue", async () => {
  const { defineComponent, h } = await import("vue");
  const Icon = defineComponent({
    inheritAttrs: false,
    setup(_props, { attrs }) {
      return () => h("span", attrs);
    },
  });
  return Object.fromEntries(["DatabaseZap", "Download", "Loader2", "Maximize2", "Minimize2", "RefreshCw"].map((name) => [name, Icon]));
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

vi.mock("@/components/ui/badge", async () => ({ Badge: await passthrough("span") }));
vi.mock("@/components/ui/button", async () => ({ Button: await passthrough("button") }));
vi.mock("@/components/ui/dropdown-menu", async () => ({
  DropdownMenu: await passthrough("div"),
  DropdownMenuContent: await passthrough("div"),
  DropdownMenuTrigger: await passthrough("div"),
  DropdownMenuItem: await passthrough("button"),
}));

import DiagramActionBar from "../DiagramActionBar.vue";

const mountedApps: App[] = [];

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
});

const BASE_PROPS = {
  loadingDiagram: false,
  tablesCount: 2,
  diagramReady: true,
  isFullscreen: false,
  draftTableCount: 0,
  canSyncStructure: true,
};

function mountActionBar(props: Partial<typeof BASE_PROPS> = {}) {
  const emitted: Record<string, unknown[]> = {};
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(DiagramActionBar, {
    ...BASE_PROPS,
    ...props,
    "onExport-format": (format: string) => (emitted["export-format"] ??= []).push(format),
    onRefresh: () => (emitted.refresh ??= []).push(true),
    "onToggle-fullscreen": () => (emitted["toggle-fullscreen"] ??= []).push(true),
    "onSync-to-database": () => (emitted["sync-to-database"] ??= []).push(true),
  });
  // The tooltip directive is covered by its own dedicated spec; a no-op here
  // keeps this test on the bar's own behaviour.
  app.directive("app-tooltip", {});
  app.mount(host);
  mountedApps.push(app);
  return { host, emitted };
}

function buttonByText(host: HTMLElement, text: string) {
  return [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === text);
}

function buttonByLabel(host: HTMLElement, label: string) {
  return host.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null;
}

describe("DiagramActionBar", () => {
  it("offers every export format and emits the chosen one", async () => {
    const { host, emitted } = mountActionBar();
    await nextTick();

    for (const key of ["diagram.exportSvg", "diagram.exportPng", "diagram.exportJson", "diagram.exportDbml", "diagram.exportMermaid"]) {
      expect(buttonByText(host, key), `missing export entry ${key}`).toBeTruthy();
    }

    buttonByText(host, "diagram.exportMermaid")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await nextTick();

    expect(emitted["export-format"]).toEqual(["mermaid"]);
  });

  it("holds the export button back while loading or without tables", async () => {
    const { host } = mountActionBar({ tablesCount: 0 });
    await nextTick();
    expect(buttonByLabel(host, "diagram.export")!.disabled).toBe(true);

    const { host: readyHost } = mountActionBar();
    await nextTick();
    expect(buttonByLabel(readyHost, "diagram.export")!.disabled).toBe(false);

    const { host: loadingHost } = mountActionBar({ loadingDiagram: true });
    await nextTick();
    expect(buttonByLabel(loadingHost, "diagram.export")!.disabled).toBe(true);
  });

  it("gates refresh on a ready diagram and emits it", async () => {
    const { host, emitted } = mountActionBar({ diagramReady: false });
    await nextTick();
    const refresh = buttonByLabel(host, "diagram.refresh")!;
    expect(refresh.disabled).toBe(true);

    const { host: readyHost, emitted: readyEmitted } = mountActionBar();
    await nextTick();
    const readyRefresh = buttonByLabel(readyHost, "diagram.refresh")!;
    expect(readyRefresh.disabled).toBe(false);
    readyRefresh.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await nextTick();
    expect(readyEmitted.refresh).toEqual([true]);
    expect(emitted.refresh).toBeUndefined();
  });

  it("swaps the fullscreen label with the state", async () => {
    const { host } = mountActionBar({ isFullscreen: false });
    await nextTick();
    expect(buttonByLabel(host, "diagram.fullscreen")).toBeTruthy();
    expect(buttonByLabel(host, "diagram.exitFullscreen")).toBeNull();

    const { host: fullscreenHost, emitted } = mountActionBar({ isFullscreen: true });
    await nextTick();
    const exitButton = buttonByLabel(fullscreenHost, "diagram.exitFullscreen");
    expect(exitButton).toBeTruthy();
    expect(buttonByLabel(fullscreenHost, "diagram.fullscreen")).toBeNull();

    exitButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await nextTick();
    expect(emitted["toggle-fullscreen"]).toEqual([true]);
  });

  it("only enables structure sync when supported and a draft exists", async () => {
    const { host } = mountActionBar({ draftTableCount: 0 });
    await nextTick();
    expect(buttonByLabel(host, "diagram.syncToDatabase")!.disabled).toBe(true);

    const { host: draftHost } = mountActionBar({ draftTableCount: 3 });
    await nextTick();
    const sync = buttonByLabel(draftHost, "diagram.syncToDatabase")!;
    expect(sync.disabled).toBe(false);
    expect(sync.textContent?.trim()).toContain("3");

    const { host: unsupportedHost } = mountActionBar({ canSyncStructure: false, draftTableCount: 3 });
    await nextTick();
    expect(buttonByLabel(unsupportedHost, "diagram.structureSyncNotSupported")!.disabled).toBe(true);
  });
});
