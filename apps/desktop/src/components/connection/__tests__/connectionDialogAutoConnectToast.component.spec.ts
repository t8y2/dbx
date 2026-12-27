// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { TooltipProvider } from "reka-ui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import ConnectionDialog from "../ConnectionDialog.vue";

const toastMock = vi.hoisted(() => vi.fn(() => 1));

vi.mock("@/composables/useToast", async (original) => {
  const actual = await original<typeof import("@/composables/useToast")>();
  return { ...actual, useToast: () => ({ toast: toastMock, dismissToast: vi.fn() }) };
});

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listenAgentInstallProgress: async () => () => {},
  loadTunnelProfiles: async () => [],
  loadEditorSettings: async () => null,
  saveEditorSettings: async () => {},
  listPlugins: async () => [],
  listInstalledAgentsLocal: async () => [],
  listInstalledAgents: async () => [],
  disconnectDb: async () => {},
  listSshConfigHosts: async () => [],
  listJdbcDrivers: async () => [],
  listJdbcLocalBundles: async () => [],
  listJdbcMavenBundles: async () => [],
}));

const mounted: Array<{ app: App; host: HTMLElement }> = [];

afterEach(() => {
  for (const { app, host } of mounted.splice(0)) {
    app.unmount();
    host.remove();
  }
  document.body.innerHTML = "";
});

async function mountDialog() {
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  useSettingsStore(pinia).editorSettings.autoConnectAfterCreateMode = "all";
  const add = vi.spyOn(store, "addConnection").mockResolvedValue(undefined);
  const connect = vi.spyOn(store, "connect");
  const open = ref(true);
  const Root = defineComponent({
    setup() {
      return () =>
        open.value
          ? h(TooltipProvider, null, () =>
              h(ConnectionDialog, {
                open: open.value,
                "onUpdate:open": (value: boolean) => {
                  open.value = value;
                },
              }),
            )
          : null;
    },
  });
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(Root);
  mounted.push({ app, host });
  app.use(pinia).use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(host);
  await nextTick();
  return { add, connect, open };
}

function saveAndConnectButton() {
  return Array.from(document.querySelectorAll("button")).find((el) => el.textContent?.trim() === "Save & Connect")!;
}

async function openNewMysqlConnectionForm() {
  document.querySelector<HTMLElement>('[data-db-option="mysql"]')!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  await nextTick();
}

describe("ConnectionDialog auto-connect feedback", () => {
  it("shows the failure toast after the dialog unmounts", async () => {
    toastMock.mockClear();
    const { connect, open } = await mountDialog();
    connect.mockRejectedValue(new Error("Access denied"));
    await openNewMysqlConnectionForm();

    saveAndConnectButton().click();

    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(open.value).toBe(false));
    await vi.waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.stringContaining("Connection failed: Access denied"), 5000));
  });

  it("shows the success toast after the dialog unmounts", async () => {
    toastMock.mockClear();
    const { connect, open } = await mountDialog();
    connect.mockResolvedValue(undefined);
    await openNewMysqlConnectionForm();

    saveAndConnectButton().click();

    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(open.value).toBe(false));
    await vi.waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.stringMatching(/^Connected to /), 2000));
  });
});
