// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { InstalledPlugin } from "@/types/database";

const { store, settings, backend } = vi.hoisted(() => ({
  store: {
    connectionGroupOptions: [],
    newConnectionGroupId: null,
    selectedConnectionGroupId: null,
    addConnection: vi.fn(),
    updateConnection: vi.fn(),
    connect: vi.fn(),
    ensureConnected: vi.fn(),
    addEphemeralConnection: vi.fn(),
    removeConnection: vi.fn(),
    startEditing: vi.fn(),
    stopEditing: vi.fn(),
    clearConnectionError: vi.fn(),
    updateConnectionDatabaseInfo: vi.fn(),
    applyGlobalTimeouts: vi.fn((config) => config),
    getConfig: vi.fn(),
  },
  settings: {
    editorSettings: {
      sidebarShowConnectionNotes: false,
      globalConnectTimeoutSecs: 10,
      globalQueryTimeoutSecs: 0,
      globalWriteTimeoutSecs: 0,
      globalIdleDisconnectSecs: 0,
      globalKeepaliveIntervalSecs: 30,
      writeTimeoutInheritConnectionIds: [],
      idleDisconnectInheritConnectionIds: [],
      keepaliveIntervalInheritConnectionIds: [],
    },
    rememberedDatabaseForConnection: vi.fn(() => ""),
    persistEditorSettings: vi.fn(),
    updateEditorSettings: vi.fn(),
    updateEditorSettingsAndPersist: vi.fn(),
  },
  backend: {
    connectDb: vi.fn(),
    disconnectDb: vi.fn(),
    testConnectionWithInfo: vi.fn(),
    listDatabases: vi.fn(),
    listPlugins: vi.fn(),
    listJdbcDrivers: vi.fn(),
    listJdbcMavenBundles: vi.fn(),
    listJdbcLocalBundles: vi.fn(),
    listSshConfigHosts: vi.fn(),
    listInstalledAgentsLocal: vi.fn(),
    listenAgentInstallProgress: vi.fn(),
  },
}));

vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => store, CONNECTION_ATTEMPT_CANCELLED_MESSAGE: "cancelled" }));
vi.mock("@/stores/settingsStore", async (original) => ({ ...(await original<typeof import("@/stores/settingsStore")>()), useSettingsStore: () => settings }));
vi.mock("@/stores/tunnelProfileStore", () => ({ useTunnelProfileStore: () => ({ profiles: [], profileById: () => undefined, init: vi.fn() }) }));
vi.mock("@/lib/backend/api", async (original) => ({ ...(await original<typeof import("@/lib/backend/api")>()), ...backend }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

vi.mock("@/components/ui/dialog", async () => {
  const { defineComponent, h } = await import("vue");
  const passthrough = defineComponent({
    setup:
      (_props, { slots }) =>
      () =>
        h("div", slots.default?.()),
  });
  const Dialog = defineComponent({
    props: { open: Boolean },
    emits: ["update:open"],
    setup:
      (props, { slots, emit }) =>
      () =>
        props.open ? h("section", [h("button", { "data-testid": "dismiss-dialog", onClick: () => emit("update:open", false) }, "Dismiss"), slots.default?.()]) : null,
  });
  return { Dialog, DialogContent: passthrough, DialogHeader: passthrough, DialogTitle: passthrough, DialogFooter: passthrough };
});
vi.mock("@/components/ui/button", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    Button: defineComponent({
      inheritAttrs: false,
      setup:
        (_props, { attrs, slots }) =>
        () =>
          h("button", attrs, slots.default?.()),
    }),
  };
});
vi.mock("@/components/ui/input", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    Input: defineComponent({
      props: ["modelValue"],
      emits: ["update:modelValue"],
      setup:
        (props, { attrs, emit }) =>
        () =>
          h("input", { ...attrs, value: props.modelValue, onInput: (event: Event) => emit("update:modelValue", (event.target as HTMLInputElement).value) }),
    }),
  };
});
vi.mock("@/components/ui/PasswordInput.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    default: defineComponent({
      props: ["modelValue"],
      emits: ["update:modelValue"],
      setup:
        (props, { attrs, emit }) =>
        () =>
          h("input", { ...attrs, type: "password", value: props.modelValue, onInput: (event: Event) => emit("update:modelValue", (event.target as HTMLInputElement).value) }),
    }),
  };
});
vi.mock("@/components/ui/tabs", async () => {
  const { defineComponent, h } = await import("vue");
  const pass = defineComponent({
    setup:
      (_props, { slots }) =>
      () =>
        h("div", slots.default?.()),
  });
  const TabsContent = defineComponent({
    props: ["value"],
    setup:
      (props, { slots }) =>
      () =>
        props.value === "connection" ? h("div", slots.default?.()) : null,
  });
  return { Tabs: pass, TabsContent, TabsList: pass, TabsTrigger: pass };
});
vi.mock("@/components/ui/tooltip", async () => {
  const { defineComponent, h } = await import("vue");
  const pass = defineComponent({
    setup:
      (_props, { slots }) =>
      () =>
        h("span", slots.default?.()),
  });
  return { HelpTooltip: pass, Tooltip: pass, TooltipContent: pass, TooltipTrigger: pass };
});

import ConnectionDialog from "@/components/connection/ConnectionDialog.vue";

const FAVORITES_KEY = "dbx-connection-picker-favorites";
const PLUGIN_OPTION = "plugin-provider:io.dbx.ssh/io.dbx.ssh.connection";
const mountedApps: App[] = [];

async function settle() {
  for (let i = 0; i < 8; i++) await nextTick();
}

function storeFavorites(values: string[]) {
  localStorage.setItem(FAVORITES_KEY, JSON.stringify(values));
}

function savedFavorites(): string[] {
  return JSON.parse(localStorage.getItem(FAVORITES_KEY) ?? "[]") as string[];
}

async function mountDialog() {
  const props = reactive({ open: true });
  const container = document.createElement("div");
  document.body.append(container);
  const app = createApp(
    defineComponent({
      setup: () => () =>
        h(ConnectionDialog, {
          ...props,
          "onUpdate:open": (value: boolean) => {
            props.open = value;
          },
        }),
    }),
  );
  app.use(i18n);
  mountedApps.push(app);
  app.mount(container);
  await settle();
  return props;
}

function navLabels(): string[] {
  return [...document.querySelectorAll("[data-connection-category-nav] button")].map((button) => button.textContent?.trim() ?? "");
}

function currentNavLabel(): string | undefined {
  return document.querySelector<HTMLButtonElement>('[data-connection-category-nav] button[aria-current="page"]')?.textContent?.trim();
}

function cardLabels(): string[] {
  return [...document.querySelectorAll(".connection-db-picker-option")].map((button) => button.textContent?.trim() ?? "");
}

function favoriteToggle(value: string): HTMLButtonElement {
  const toggle = document.querySelector<HTMLButtonElement>(`[data-favorite-db="${value}"]`);
  expect(toggle).toBeTruthy();
  return toggle!;
}

function nextButton(): HTMLButtonElement {
  const button = [...document.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === i18n.global.t("connection.next"));
  expect(button).toBeTruthy();
  return button as HTMLButtonElement;
}

function clearButton(): HTMLButtonElement {
  const button = [...document.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === i18n.global.t("connection.clearFavorites"));
  expect(button).toBeTruthy();
  return button as HTMLButtonElement;
}

function navButtonByLabel(label: string): HTMLButtonElement {
  const button = [...document.querySelectorAll<HTMLButtonElement>("[data-connection-category-nav] button")].find((candidate) => candidate.textContent?.trim() === label);
  expect(button).toBeTruthy();
  return button!;
}

function favoritesNavButton(): HTMLButtonElement {
  return navButtonByLabel(i18n.global.t("connection.databaseCategoryFavorites"));
}

function hasClearButton(): boolean {
  return [...document.querySelectorAll("button")].some((button) => button.textContent?.trim() === i18n.global.t("connection.clearFavorites"));
}

function selectedRow(label: string) {
  return expect(document.body.textContent).toContain(`${i18n.global.t("connection.selectedDatabase")}: ${label}`);
}

async function setSearch(value: string) {
  const search = document.querySelector<HTMLInputElement>("[data-connection-db-search]")!;
  search.value = value;
  search.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  i18n.global.locale.value = "en";
  for (const fn of Object.values(backend)) fn.mockResolvedValue([]);
  backend.listenAgentInstallProgress.mockResolvedValue(() => {});
});

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
});

function sshPlugin(): InstalledPlugin {
  return {
    manifest: {
      id: "io.dbx.ssh",
      name: "SSH server",
      drivers: [],
      contributions: [
        {
          type: "connection-provider",
          id: "io.dbx.ssh.connection",
          label: "SSH server",
          database_type: "ssh",
          fields: [{ key: "host", label: "Host", type: "text", binding: "host", default: "ssh.example.com" }],
        },
      ],
    },
    compatibility: { compatible: true, errors: [], warnings: [] },
  };
}

describe("ConnectionDialog favorites category", () => {
  it("opens on the favorites category and selects the first favorite when favorites exist", async () => {
    storeFavorites(["postgres", "redis"]);
    await mountDialog();

    expect(navLabels()[0]).toBe(i18n.global.t("connection.databaseCategoryFavorites"));
    expect(currentNavLabel()).toBe(i18n.global.t("connection.databaseCategoryFavorites"));
    expect(cardLabels()).toEqual(["PostgreSQL", "Redis"]);
    selectedRow("PostgreSQL");
  });

  it("keeps the relational category when nothing is favorited", async () => {
    await mountDialog();

    expect(navLabels()[0]).toBe(i18n.global.t("connection.databaseCategoryFavorites"));
    expect(currentNavLabel()).toBe(i18n.global.t("connection.databaseCategorySql"));
    expect(cardLabels()).toContain("MySQL");
  });

  it.each(["iconView", "listView"])("stars a database from %s without selecting it or leaving the picker", async (view) => {
    await mountDialog();
    document.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t(`connection.${view}`)}"]`)!.click();
    await settle();

    favoriteToggle("postgres").click();
    await settle();

    expect(savedFavorites()).toEqual(["postgres"]);
    expect(favoriteToggle("postgres").getAttribute("aria-pressed")).toBe("true");
    selectedRow("MySQL");
    expect(document.querySelector("[data-connection-db-search]")).not.toBeNull();
  });

  it("removes a favorite when its star is clicked again", async () => {
    await mountDialog();

    favoriteToggle("postgres").click();
    await settle();
    expect(savedFavorites()).toEqual(["postgres"]);

    favoriteToggle("postgres").click();
    await settle();

    expect(savedFavorites()).toEqual([]);
    expect(favoriteToggle("postgres").getAttribute("aria-pressed")).toBe("false");
  });

  it("stays on the favorites category when a favorited card is selected", async () => {
    storeFavorites(["mysql", "redis"]);
    await mountDialog();

    const redisCard = [...document.querySelectorAll<HTMLButtonElement>(".connection-db-picker-option")].find((card) => card.textContent?.includes("Redis"));
    redisCard!.click();
    await settle();

    selectedRow("Redis");
    expect(currentNavLabel()).toBe(i18n.global.t("connection.databaseCategoryFavorites"));
    expect(cardLabels()).toEqual(["MySQL", "Redis"]);
  });

  it("falls back to the next favorite after unfavoriting the selected one", async () => {
    storeFavorites(["mysql", "redis"]);
    await mountDialog();
    selectedRow("MySQL");

    favoriteToggle("mysql").click();
    await settle();

    expect(savedFavorites()).toEqual(["redis"]);
    selectedRow("Redis");
    expect(currentNavLabel()).toBe(i18n.global.t("connection.databaseCategoryFavorites"));
  });

  it("shows the empty state and disables Next after removing the last favorite", async () => {
    storeFavorites(["mysql"]);
    await mountDialog();

    favoriteToggle("mysql").click();
    await settle();

    expect(document.body.textContent).toContain(i18n.global.t("connection.noFavoriteDatabases"));
    expect(document.body.textContent).toContain(i18n.global.t("connection.favoriteDatabasesHint"));
    expect(nextButton().disabled).toBe(true);
  });

  it("does not duplicate favorites and category entries while searching", async () => {
    storeFavorites(["mysql"]);
    await mountDialog();

    await setSearch("mysql");

    expect(document.querySelectorAll('[data-db-option="mysql"]')).toHaveLength(1);
    expect(document.body.textContent).not.toContain(i18n.global.t("connection.noFavoriteDatabases"));
  });

  it("keeps a favorite of an uninstalled plugin out of the list but in storage", async () => {
    storeFavorites([PLUGIN_OPTION]);
    backend.listPlugins.mockResolvedValue([]);
    await mountDialog();

    expect(currentNavLabel()).toBe(i18n.global.t("connection.databaseCategorySql"));
    expect(document.querySelector(`[data-favorite-db="${PLUGIN_OPTION}"]`)).toBeNull();
    expect(savedFavorites()).toEqual([PLUGIN_OPTION]);
  });

  it("restores a plugin favorite once the plugin is installed again", async () => {
    storeFavorites([PLUGIN_OPTION]);
    backend.listPlugins.mockResolvedValue([sshPlugin()]);
    await mountDialog();

    expect(currentNavLabel()).toBe(i18n.global.t("connection.databaseCategoryFavorites"));
    expect(cardLabels()).toEqual(["SSH server"]);
    expect(favoriteToggle(PLUGIN_OPTION).getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps unstarred toggles hidden until hover or focus and always shows starred ones", async () => {
    await mountDialog();

    expect(favoriteToggle("postgres").className).toContain("opacity-0");
    expect(favoriteToggle("postgres").className).toContain("group-hover:opacity-100");
    expect(favoriteToggle("postgres").className).toContain("group-focus-within:opacity-100");
    // Touch and other hover-less devices have no hover: keep the toggle reachable there.
    expect(favoriteToggle("postgres").className).toContain("pointer-coarse:opacity-100");
    expect(favoriteToggle("postgres").className).toContain("[@media(hover:none)]:opacity-100");

    favoriteToggle("postgres").click();
    await settle();

    expect(favoriteToggle("postgres").className).toContain("opacity-100");
    expect(favoriteToggle("postgres").className).not.toContain("opacity-0");
  });

  it("clears every favorite from the manage row in the favorites category", async () => {
    storeFavorites(["mysql", "redis"]);
    await mountDialog();

    expect(clearButton().disabled).toBe(false);
    clearButton().click();
    await settle();

    expect(savedFavorites()).toEqual([]);
    expect(document.body.textContent).toContain(i18n.global.t("connection.noFavoriteDatabases"));
    expect(nextButton().disabled).toBe(true);
    expect(hasClearButton()).toBe(false);
  });

  it("shows the manage row only once the favorites list has entries", async () => {
    await mountDialog();
    expect(hasClearButton()).toBe(false);

    favoritesNavButton().click();
    await settle();
    expect(hasClearButton()).toBe(false);
    expect(document.body.textContent).toContain(i18n.global.t("connection.favoriteDatabasesHint"));

    navButtonByLabel(i18n.global.t("connection.databaseCategorySql")).click();
    await settle();
    favoriteToggle("mysql").click();
    await settle();
    favoritesNavButton().click();
    await settle();

    expect(hasClearButton()).toBe(true);
    expect(clearButton().disabled).toBe(false);
  });

  it("keeps a selection made before the plugin list finishes loading", async () => {
    storeFavorites([PLUGIN_OPTION]);
    let resolvePlugins: (plugins: InstalledPlugin[]) => void = () => undefined;
    backend.listPlugins.mockReturnValue(
      new Promise<InstalledPlugin[]>((resolve) => {
        resolvePlugins = resolve;
      }),
    );
    await mountDialog();

    document.querySelector<HTMLButtonElement>('[data-db-option="postgres"]')!.click();
    await settle();
    selectedRow("PostgreSQL");

    resolvePlugins([sshPlugin()]);
    await settle();

    expect(currentNavLabel()).toBe(i18n.global.t("connection.databaseCategorySql"));
    selectedRow("PostgreSQL");
  });
});
