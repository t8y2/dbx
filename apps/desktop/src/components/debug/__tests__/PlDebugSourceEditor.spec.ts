// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createApp, type App } from "vue";
import { createI18n } from "vue-i18n";
import PlDebugSourceEditor from "../PlDebugSourceEditor.vue";

const state = vi.hoisted(() => ({ closeTab: vi.fn(), getObjectSource: vi.fn(), status: {} as Record<string, unknown> }));
vi.mock("@/stores/queryStore", () => ({
  useQueryStore: () => ({
    tabs: [
      { mode: "query", id: "other" },
      { mode: "pl-debug", id: "debug" },
    ],
    closeTab: state.closeTab,
  }),
}));
vi.mock("@/stores/plDebugStore", () => ({ usePlDebugStore: () => ({ status: state.status, connectionId: "c", database: "db", target: { schema: "APP", objectType: "PROCEDURE", objectName: "P" }, currentFrame: 0, hasSession: true }) }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ connectionStateRevision: () => 1 }) }));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: {} }) }));
vi.mock("@/lib/backend/api", () => ({ getObjectSource: state.getObjectSource }));
vi.mock("@/composables/useTheme", async () => ({ useTheme: () => ({ isDark: () => false }) }));

let app: App;
afterEach(() => {
  app?.unmount();
  vi.resetAllMocks();
});

function mount(status: Record<string, unknown>) {
  state.status = status;
  const root = document.createElement("div");
  app = createApp(PlDebugSourceEditor);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: { common: { retry: "Retry" }, contextMenu: { closeTab: "Close tab" }, plDebug: { source: { unavailable: "Unavailable", loading: "Loading" } } } } }));
  app.mount(root);
  return root;
}

it("allows retry after an empty source and delegates closure to the debug tab", async () => {
  state.getObjectSource.mockResolvedValue({ source: "" });
  const root = mount({});
  await vi.waitFor(() => expect(root.textContent).toContain("Retry"));
  const calls = state.getObjectSource.mock.calls.length;
  root.querySelector("button")!.click();
  await vi.waitFor(() => expect(state.getObjectSource.mock.calls.length).toBeGreaterThan(calls));
  await vi.waitFor(() => expect(root.querySelectorAll("button")).toHaveLength(2));
  root.querySelectorAll("button")[1]!.click();
  expect(state.closeTab).toHaveBeenCalledWith("debug");
});

it("keeps close available without fetching an unverified native frame", () => {
  const root = mount({ sourceMappingState: "unavailable" });
  expect(root.textContent).toContain("Unavailable");
  expect(root.textContent).not.toContain("Retry");
  root.querySelector("button")!.click();
  expect(state.closeTab).toHaveBeenCalledWith("debug");
  expect(state.getObjectSource).not.toHaveBeenCalled();
});

it("keeps the guarded close action available while source loading is pending", async () => {
  state.getObjectSource.mockReturnValue(new Promise(() => {}));
  const root = mount({});
  await vi.waitFor(() => expect(root.textContent).toContain("Loading"));
  expect(root.querySelector("button")?.textContent).toBe("Close tab");
  root.querySelector("button")!.click();
  expect(state.closeTab).toHaveBeenCalledWith("debug");
});
