// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  desktop: vi.fn(),
  appImported: vi.fn(),
  reloadLocale: vi.fn(),
  migrationStatus: vi.fn(),
  migrationStart: vi.fn(),
  migrationRetry: vi.fn(),
  migrationCleanupBackups: vi.fn(),
  loadWebCapabilities: vi.fn(),
}));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: mocks.desktop }));
vi.mock("@/lib/backend/api", () => mocks);
vi.mock("@/i18n", () => ({ loadSavedLocale: mocks.reloadLocale }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const readyStatus = { state: "not_required", needsMigration: false, keyRecoveryRequired: false };
let businessReady: ReturnType<typeof deferred<void>>;
let mountedApp: App | undefined;
let root: HTMLDivElement;

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  sessionStorage.clear();
  mocks.desktop.mockReturnValue(true);
  mocks.migrationStatus.mockResolvedValue(readyStatus);
  mocks.reloadLocale.mockResolvedValue(undefined);
  mocks.loadWebCapabilities.mockResolvedValue({ passwordViewerEnabled: true });
  businessReady = deferred<void>();
  root = document.createElement("div");
  document.body.append(root);
  vi.doMock("../App.vue", async () => {
    mocks.appImported();
    await businessReady.promise;
    return {
      __esModule: true,
      default: defineComponent({
        props: ["startupAuthentication"],
        setup: (props) => () => h("main", { "data-business-app": "" }, JSON.stringify(props.startupAuthentication ?? null)),
      }),
    };
  });
  vi.doMock("@/components/auth/LoginPage.vue", () => ({
    __esModule: true,
    default: defineComponent({
      props: ["setupMode"],
      emits: ["authenticated"],
      setup:
        (props, { emit }) =>
        () =>
          h("button", { "data-login": "", onClick: () => emit("authenticated") }, props.setupMode ? "setup" : "login"),
    }),
  }));
  vi.doMock("@/components/migration/SecurityMigrationWizard.vue", () => ({
    __esModule: true,
    default: defineComponent({
      props: ["store"],
      setup: (props) => () =>
        h(
          "button",
          {
            "data-migration": "",
            onClick: async () => {
              await props.store.start();
              props.store.enter();
            },
          },
          "migrate",
        ),
    }),
  }));
});

afterEach(() => {
  mountedApp?.unmount();
  mountedApp = undefined;
  root.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mountGate(localeReady?: Promise<void>) {
  const { default: Gate } = await import("../StartupGate.vue");
  mountedApp = createApp(Gate, { localeReady });
  mountedApp.config.errorHandler = vi.fn();
  mountedApp.mount(root);
}

describe("startup boundary", () => {
  it("reloads the startup document only after the user retries a failed locale load", async () => {
    const reload = vi.spyOn(window.location, "reload").mockImplementation(() => undefined);
    const locale = deferred<void>();
    businessReady.resolve();
    await mountGate(locale.promise);
    await vi.waitFor(() => expect(mocks.migrationStatus).toHaveBeenCalledTimes(1));
    locale.reject(new Error("locale download failed"));
    await vi.waitFor(() => expect(root.querySelector('[role="alert"]')).not.toBeNull());
    expect(mocks.appImported).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    root.querySelector("button")!.click();
    expect(reload).toHaveBeenCalledTimes(1);
    await nextTick();
    expect(mocks.reloadLocale).not.toHaveBeenCalled();
    expect(mocks.appImported).not.toHaveBeenCalled();
    expect(mocks.migrationStatus).toHaveBeenCalledTimes(1);
  });
});
