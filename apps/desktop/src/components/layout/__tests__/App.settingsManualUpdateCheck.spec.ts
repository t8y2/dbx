// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, nextTick, type App, type ComponentInternalInstance, type VNode } from "vue";
import DbxApp from "@/App.vue";
import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settingsStore";

let app: App | undefined;
let container: HTMLElement | undefined;

function findComponent(vnode: VNode | null, name: string): ComponentInternalInstance | undefined {
  const instance = vnode?.component;
  if (instance) {
    if (instance.type.name === name || ("__name" in instance.type && instance.type.__name === name)) return instance;
    return findComponent(instance.subTree, name);
  }
  for (const child of Array.isArray(vnode?.children) ? vnode.children : []) {
    if (typeof child !== "object" || child === null || !("component" in child)) continue;
    const found = findComponent(child, name);
    if (found) return found;
  }
}

afterEach(async () => {
  app?.unmount();
  app = undefined;
  await vi.dynamicImportSettled();
  container?.remove();
  container = undefined;
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("manual update check in settings when toolbar entry is hidden (#16430)", () => {
  it("runs app update checks from Settings without showing the toolbar entry or forcing the modal open", async () => {
    const updateCheckCalls: string[] = [];
    vi.stubGlobal(
      "EventSource",
      class extends EventTarget {
        close = vi.fn();
      },
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const { pathname, search } = new URL(input, window.location.href);
        if (pathname === "/api/update/check") {
          updateCheckCalls.push(`${pathname}${search}`);
          return Response.json({
            current_version: "1.0.0",
            latest_version: "1.2.0",
            update_available: true,
            portable_mode: false,
            manual_update_only: false,
            release_name: "v1.2.0",
            release_url: "https://github.com/t8y2/dbx/releases/tag/v1.2.0",
            release_notes: "Manual check release notes",
            channel: "stable",
          });
        }
        if (pathname === "/api/connection/list") return Response.json([]);
        if (pathname === "/api/layout/sidebar") return Response.json(null);
        if (pathname === "/api/saved-sql") return Response.json({ files: [], folders: [] });
        if (pathname === "/api/version") return Response.json({ version: "1.0.0" });
        if (pathname === "/api/changelog/index") return Response.json({ releases: [] });
        return Response.json([]);
      }),
    );

    const pinia = createPinia();
    setActivePinia(pinia);
    const settings = useSettingsStore();
    settings.editorSettings.toolbarItems.checkUpdates = false;
    settings.editorSettings.autoUpdateApp = false;

    container = document.createElement("div");
    document.body.append(container);
    app = createApp(DbxApp, { startupAuthentication: { required: false, authenticated: true, setup_required: false } })
      .use(pinia)
      .use(i18n);
    app.mount(container);

    const findSidebar = () => findComponent(app?._instance?.subTree ?? null, "AppSidebar");
    await vi.waitFor(() => expect(findSidebar()).toBeDefined(), { timeout: 5000 });
    expect(container.querySelector("[data-toolbar-update-trigger]")).toBeNull();
    expect(updateCheckCalls).toHaveLength(0);

    findSidebar()!.emit("openSettings", "updates");
    await nextTick();

    const checkLabel = i18n.global.t("settings.checkUpdates");
    const findCheckButton = () => container?.querySelector<HTMLButtonElement>(`button[aria-label="${checkLabel}"]`) ?? null;
    await vi.waitFor(() => expect(findCheckButton()).not.toBeNull(), { timeout: 5000 });

    findCheckButton()!.click();

    await vi.waitFor(() => expect(updateCheckCalls).toHaveLength(1), { timeout: 5000 });
    await vi.waitFor(() => expect(findCheckButton()?.disabled).toBe(false), { timeout: 5000 });
    await vi.waitFor(() => expect(container?.textContent).toContain("1.2.0"), { timeout: 5000 });
    expect(container.textContent).toContain(i18n.global.t("settings.updateAll"));
    expect(container.querySelector("[data-toolbar-update-trigger]")).toBeNull();
    expect(document.body.querySelector("[data-update-scroll-region]")).toBeNull();

    // Clicking the ChangelogPanel "Check for updates" button in Settings also runs a manual check.
    const changelogCheckLabel = i18n.global.t("updates.check");
    const changelogCheckButton = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-settings-search-id="updates"] button')).find((button) => button.textContent?.trim() === changelogCheckLabel);
    expect(changelogCheckButton).toBeDefined();
    changelogCheckButton!.click();
    await vi.waitFor(() => expect(updateCheckCalls).toHaveLength(2), { timeout: 5000 });
    await vi.waitFor(() => expect(findCheckButton()?.disabled).toBe(false), { timeout: 5000 });

    // Clicking the DBX row in Settings opens the Update Center and re-checks updates even while hidden.
    const updateClientLabel = i18n.global.t("settings.updateClient");
    const clientRowButton = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-settings-search-id="updates"] button')).find((button) => button.textContent?.includes(updateClientLabel));
    expect(clientRowButton).toBeDefined();
    clientRowButton!.click();

    await vi.waitFor(() => expect(document.body.querySelector("[data-update-scroll-region]")).not.toBeNull(), { timeout: 5000 });
    await vi.waitFor(() => expect(updateCheckCalls).toHaveLength(3), { timeout: 5000 });
    expect(document.body.textContent).toContain("Manual check release notes");
  });
});
