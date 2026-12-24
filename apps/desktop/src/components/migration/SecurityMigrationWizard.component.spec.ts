// @vitest-environment happy-dom
import { createApp, h, nextTick, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, expect, it, vi } from "vitest";
import en from "@/i18n/locales/en";
import { useMigrationStore } from "@/stores/migrationStore";
import SecurityMigrationWizard from "./SecurityMigrationWizard.vue";

const mocks = vi.hoisted(() => ({ desktop: vi.fn(), open: vi.fn() }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: mocks.desktop }));
vi.mock("@/lib/backend/platform", () => ({ isMacOS: () => false }));
vi.mock("@/lib/backend/api", () => ({ openTemporaryWorkspace: mocks.open }));
vi.mock("@/i18n", () => ({ setLocale: vi.fn() }));
vi.mock("@/lib/export/saveTextFile", () => ({ saveTextFile: vi.fn() }));
vi.mock("@/lib/common/clipboard", () => ({ copyToClipboard: vi.fn() }));

let app: App;
async function mount(desktop: boolean, state: "succeeded" | "not_required" | "pending") {
  mocks.desktop.mockReturnValue(desktop);
  const migrationStatus = vi.fn().mockResolvedValue({
    state,
    needsMigration: state === "pending",
    keyRecoveryRequired: state !== "pending",
    keyProviderAvailable: false,
    errorCode: "SECRET_RECORD_UNREADABLE",
    connectionCount: 1,
    encryptedRecordCount: 2,
    databasePlaintextCount: 0,
  });
  const store = useMigrationStore({ migrationStatus, migrationStart: vi.fn(), migrationRetry: vi.fn(), migrationCleanupBackups: vi.fn() });
  await store.initialize();
  const host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({ render: () => h(SecurityMigrationWizard, { store }) });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(host);
  return host;
}

afterEach(() => {
  app?.unmount();
  document.body.replaceChildren();
  vi.resetAllMocks();
});

it.each(["not_required", "succeeded"] as const)("offers only recovery actions for %s and prevents duplicate launches", async (state) => {
  const host = await mount(true, state);
  expect(host.querySelector("h1")?.textContent).toBe(en.migration.recoveryTitle);
  expect(host.textContent).not.toContain(en.migration.step2);
  expect(host.textContent).not.toContain(en.migration.resetEntry);
  const button = [...host.querySelectorAll("button")].find((item) => item.textContent === en.migration.openTemporary)!;
  mocks.open.mockRejectedValue(new Error("private path"));
  button.click();
  button.click();
  await nextTick();
  await nextTick();
  expect(mocks.open).toHaveBeenCalledOnce();
  expect(host.textContent).toContain(en.migration.temporaryFailed);
  expect(host.textContent).not.toContain("private path");
});

it.each([
  [false, "succeeded"],
  [true, "pending"],
] as const)("keeps temporary mode out of web and pending migrations (%s, %s)", async (desktop, state) => {
  const host = await mount(desktop, state);
  expect(host.textContent).not.toContain(en.migration.openTemporary);
});
