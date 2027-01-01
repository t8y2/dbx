// @vitest-environment happy-dom
import { createApp } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, expect, it, vi } from "vitest";
import en from "@/i18n/locales/en";
import type { McpServerStatus } from "@/lib/backend/tauri";
import { isWindows } from "@/lib/backend/platform";
import McpInstallPanel from "./McpInstallPanel.vue";

vi.mock("@/lib/backend/platform", () => ({ isWindows: vi.fn() }));
let unmount: () => void;
afterEach(() => unmount());

function mount(windows: boolean, overrides: Partial<McpServerStatus> = {}, web = false) {
  vi.mocked(isWindows).mockReturnValue(windows);
  const root = document.createElement("div");
  const onCopy = vi.fn();
  const onInstall = vi.fn();
  const onDismiss = vi.fn();
  const app = createApp(McpInstallPanel, {
    web,
    mcpStatus: {
      installed: true,
      installation_source: "native",
      windows_native_platform: windows ? "win32-x64" : undefined,
      latest_version: "0.4.155",
      current_version: "0.4.154",
      update_available: true,
      update_command: windows ? "powershell fixture" : "brew upgrade t8y2/tap/dbx-mcp",
      ...overrides,
    } as McpServerStatus,
    busy: false,
    mcpInstalling: false,
    mcpInstallError: true,
    mcpInstallMessage: "SHA512 mismatch",
    mcpCopied: "",
    onCopy,
    onInstall,
    onDismiss,
  });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(root);
  unmount = () => app.unmount();
  return { root, onCopy, onInstall, onDismiss };
}

it("keeps Windows manual commands separate from installation and shows a dismissible error", () => {
  const { root, onCopy, onInstall, onDismiss } = mount(true);
  expect(root.querySelector("details")?.open).toBe(false);
  const [cmd, ps] = root.querySelectorAll<HTMLButtonElement>("details button");
  cmd.click();
  ps.click();
  expect(onCopy).toHaveBeenNthCalledWith(1, "install-cmd", expect.stringContaining("install-mcp.cmd 0.4.155"));
  expect(onCopy).toHaveBeenNthCalledWith(2, "install", "powershell fixture");
  expect(onInstall).not.toHaveBeenCalled();
  root.querySelector("button")!.click();
  expect(onInstall).toHaveBeenCalledOnce();
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("SHA512 mismatch");
  root.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();
  expect(onDismiss).toHaveBeenCalledOnce();
});

it("does not claim an offline Windows native version is current", () => {
  const { root } = mount(true, { latest_version: null, update_available: false });
  expect(root.querySelector("button")!.disabled).toBe(false);
  expect(root.querySelector("button")!.textContent).toContain(en.settings.mcpUpdateButton);
  expect(root.querySelectorAll("details button")).toHaveLength(1);
});

it("keeps Homebrew's original command visible with no Windows alternatives", () => {
  const { root, onCopy } = mount(false, { installation_source: "homebrew" });
  expect(root.querySelector("details")).toBeNull();
  root.querySelector("button")!.click();
  expect(onCopy).toHaveBeenCalledWith("install", "brew upgrade t8y2/tap/dbx-mcp");
});

it.each([false, true])("offers a copy-only npm upgrade command in Web regardless of Windows detection (%s)", (windows) => {
  const { root, onCopy, onInstall } = mount(windows, {}, true);
  const command = "npm install -g @dbx-app/mcp-server@latest";
  expect(root.textContent).toContain(command);
  expect(root.textContent).toContain(en.settings.mcpUpdateCommand);
  expect(root.textContent).not.toMatch(/powershell|brew upgrade|SHA512 mismatch/i);
  expect(root.querySelectorAll("button")).toHaveLength(1);
  root.querySelector("button")!.click();
  expect(onCopy).toHaveBeenCalledExactlyOnceWith("install", command);
  expect(onInstall).not.toHaveBeenCalled();
});
