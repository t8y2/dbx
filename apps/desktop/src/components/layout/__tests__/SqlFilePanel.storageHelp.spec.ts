// @vitest-environment happy-dom

import { createApp, h, nextTick, ref, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";

vi.mock("@/lib/sqlFile/sqlFileFolders", () => ({
  getSqlFileFilter: () => "",
  getSqlFileFolderPaths: () => [],
  saveSqlFileFilter: vi.fn(),
  saveSqlFileFolderPaths: vi.fn(),
  notifySqlFileFoldersChanged: vi.fn(),
}));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));

import SqlFilesBookmarksDock from "../SqlFilesBookmarksDock.vue";

const mounted: Array<{ app: App; host: HTMLElement }> = [];

function mountPanel() {
  setActivePinia(createPinia());
  const host = document.createElement("div");
  document.body.appendChild(host);
  const model = ref<"files" | "bookmarks">("files");
  const app = createApp({
    render: () =>
      h(SqlFilesBookmarksDock, {
        left: true,
        modelValue: model.value,
        "onUpdate:modelValue": (value) => {
          model.value = value;
        },
      }),
  });
  app.use(i18n);
  app.mount(host);
  mounted.push({ app, host });
  return host;
}

afterEach(() => {
  for (const { app, host } of mounted.splice(0)) {
    app.unmount();
    host.remove();
  }
});

describe("SQL file and bookmarks dock toolbar", () => {
  it("shows file storage help in the same toolbar as the files tab", async () => {
    const host = mountPanel();
    await nextTick();

    const header = host.querySelector("[role='tablist']")?.parentElement;
    expect(header).not.toBeNull();

    const label = i18n.global.t("sqlFileTree.storageHelp");
    const helpButton = header!.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    expect(helpButton).not.toBeNull();
    expect(helpButton!.querySelector("svg")).not.toBeNull();
  });

  it("keeps one close action while switching from files to bookmarks and back", async () => {
    const host = mountPanel();
    await nextTick();

    const header = host.querySelector("[role='tablist']")!.parentElement!;
    const files = header.querySelector<HTMLButtonElement>("#sql-files-dock-tab")!;
    const bookmarks = header.querySelector<HTMLButtonElement>("#bookmarks-dock-tab")!;
    expect(files.textContent?.trim()).toBe(i18n.global.t("sqlFileTree.title"));
    const countClose = () => [...header.querySelectorAll<HTMLButtonElement>("button")].filter((button) => button.getAttribute("aria-label") === i18n.global.t("common.close")).length;
    expect(countClose()).toBe(1);
    bookmarks.click();
    await nextTick();
    expect(bookmarks.getAttribute("aria-selected")).toBe("true");
    expect(countClose()).toBe(1);
    files.click();
    await nextTick();
    expect(files.getAttribute("aria-selected")).toBe("true");
    expect(countClose()).toBe(1);
  });

  it("moves keyboard focus to the newly selected tab under v-model", async () => {
    const host = mountPanel();
    await nextTick();

    const files = host.querySelector<HTMLButtonElement>("#sql-files-dock-tab")!;
    const bookmarks = host.querySelector<HTMLButtonElement>("#bookmarks-dock-tab")!;
    files.focus();
    files.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await nextTick();
    expect(bookmarks.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(bookmarks);
    expect(files.tabIndex).toBe(-1);

    bookmarks.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    await nextTick();
    expect(files.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(files);
  });
});
