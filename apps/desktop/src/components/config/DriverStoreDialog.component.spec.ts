// @vitest-environment happy-dom
import { homeDir, join } from "@tauri-apps/api/path";
import { TooltipProvider } from "reka-ui";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import { installJdbcDriverFromMaven } from "@/lib/backend/api";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { AGENT_DRIVER_CATEGORY_MAP } from "@/lib/connection/driver-category-definitions";
import DriverStoreDialog from "./DriverStoreDialog.vue";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ desktopSettings: {}, editorSettings: {} }) }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: vi.fn() }));
vi.mock("@tauri-apps/api/path", () => ({ homeDir: vi.fn(), join: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({
  listInstalledAgentsLocal: async () => [],
  listInstalledAgents: async () => Object.keys(AGENT_DRIVER_CATEGORY_MAP).map((db_type) => ({ db_type })),
  invalidateAgentRegistryCache: async () => {},
  listenAgentInstallProgress: async () => () => {},
  getAgentJavaRuntimeConfig: async () => ({ mode: "managed", custom_java_path: null }),
  getDriverStorePath: async () => null,
  getDriverStoreUsage: async () => null,
  jdbcPluginStatus: async () => ({ installed: true, compatible: true }),
  listJdbcDrivers: async () => [],
  listJdbcMavenBundles: async () => [],
  listJdbcLocalBundles: async () => [],
  installJdbcDriverFromMaven: vi.fn(async () => []),
}));

const localLabel = "Maven Local (~/.m2)";
const coordinate = "org.postgresql:postgresql:42.7.7";

beforeEach(() => {
  vi.clearAllMocks();
});

function pressEnter(element: Element) {
  element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
}

async function openRepositories(desktop: boolean) {
  vi.mocked(isTauriRuntime).mockReturnValue(desktop);
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({ render: () => h(TooltipProvider, {}, () => h(DriverStoreDialog, { activeTab: "jdbc" })) });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
  });

  const trigger = host.querySelector('.driver-store-jdbc-tab [role="combobox"]')!;
  pressEnter(trigger);
  await vi.waitFor(() => expect(document.querySelector('[role="option"]')).toBeTruthy());
  const options = Array.from(document.querySelectorAll('[role="option"]'));
  const input = host.querySelector<HTMLInputElement>(`input[placeholder="${en.driverStore.jdbcMavenCoordinatePlaceholder}"]`)!;
  const install = Array.from(host.querySelectorAll("button")).find((button) => button.textContent?.trim() === en.driverStore.jdbcMavenInstall)!;
  return { trigger, options, input, install };
}

async function selectLocalRepository(home: string, repository: string) {
  vi.mocked(homeDir).mockResolvedValue(home);
  vi.mocked(join).mockResolvedValue(repository);
  const { trigger, options, input, install } = await openRepositories(true);
  pressEnter(options.find((option) => option.textContent?.trim() === localLabel)!);
  await vi.waitFor(() => expect(trigger.textContent).toContain(localLabel));
  input.value = `  ${coordinate}  `;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  expect(install.disabled).toBe(false);
  return { input, install };
}

it.each([
  { home: "/home/tester", repository: "/home/tester/.m2/repository" },
  { home: "/home/tester/", repository: "/home/tester/.m2/repository" },
  { home: "C:\\Users\\Test User\\", repository: "C:\\Users\\Test User\\.m2\\repository" },
])("installs the JDBC coordinate from the local Maven repository under $home", async ({ home, repository }) => {
  const { input, install } = await selectLocalRepository(home, repository);
  install.click();
  await vi.waitFor(() => expect(input.value).toBe(""));
  expect(homeDir).toHaveBeenCalledOnce();
  expect(join).toHaveBeenCalledExactlyOnceWith(home, ".m2", "repository");
  expect(installJdbcDriverFromMaven).toHaveBeenCalledExactlyOnceWith(coordinate, [repository]);
});

it("offers remote Maven repositories without Maven Local on the web", async () => {
  const { options } = await openRepositories(false);
  const labels = options.map((option) => option.textContent?.trim());
  expect(labels).toContain("Maven Central");
  expect(labels).not.toContain(localLabel);
  expect(homeDir).not.toHaveBeenCalled();
});

it("keeps the coordinate and re-enables installation after homeDir fails so the same selection can be retried", async () => {
  const { input, install } = await selectLocalRepository("/home/tester/", "/home/tester/.m2/repository");
  let rejectHomeDir!: (error: Error) => void;
  const pending = new Promise<string>((_, reject) => {
    rejectHomeDir = reject;
  });
  vi.mocked(homeDir).mockReturnValueOnce(pending);
  install.click();
  await vi.waitFor(() => expect(homeDir).toHaveBeenCalledOnce());
  expect(install.disabled).toBe(true);
  rejectHomeDir(new Error("Home directory unavailable"));
  await vi.waitFor(() => expect(install.disabled).toBe(false));
  expect(toast).toHaveBeenCalledWith("Home directory unavailable", expect.any(Number));
  expect(input.value).toBe(`  ${coordinate}  `);
  expect(join).not.toHaveBeenCalled();
  expect(installJdbcDriverFromMaven).not.toHaveBeenCalled();

  install.click();
  await vi.waitFor(() => expect(input.value).toBe(""));
  expect(homeDir).toHaveBeenCalledTimes(2);
  expect(installJdbcDriverFromMaven).toHaveBeenCalledExactlyOnceWith(coordinate, ["/home/tester/.m2/repository"]);
});
