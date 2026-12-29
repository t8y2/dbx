// @vitest-environment happy-dom
import { createApp } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, expect, it, vi } from "vitest";
import en from "@/i18n/locales/en";
import PluginFolderGrantsSection from "../PluginFolderGrantsSection.vue";

const mocks = vi.hoisted(() => ({ recent: vi.fn(), forget: vi.fn(), toast: vi.fn() }));

vi.mock("@/lib/backend/api", () => ({
  recentPluginLocalFolders: mocks.recent,
  forgetPluginLocalFolderGrant: mocks.forget,
}));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));

let unmount: () => void = () => {};
afterEach(() => {
  unmount();
  mocks.recent.mockReset();
  mocks.forget.mockReset();
  mocks.toast.mockReset();
});

const grant = { id: "grant-1", name: "erm", label: "~/Desktop/erm" };

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function mountSection(): Promise<HTMLElement> {
  const root = document.createElement("div");
  const app = createApp(PluginFolderGrantsSection, { plugin: { manifest: { id: "com.jeesite.erm" } } });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(root);
  unmount = () => app.unmount();
  await flush();
  return root;
}

/**
 * A revocation the host could not persist must stay visible: the record is still
 * on disk, so `openFolderRef` would still accept it and hiding the row would
 * tell the user a permission was withdrawn when it was not.
 */
it("keeps the grant listed when the host could not remove the record", async () => {
  mocks.recent.mockResolvedValue([grant]);
  mocks.forget.mockResolvedValue(false);

  const root = await mountSection();
  expect(root.textContent).toContain("~/Desktop/erm");

  root.querySelector("button")?.click();
  await flush();

  expect(mocks.forget).toHaveBeenCalledWith("com.jeesite.erm", "grant-1");
  expect(root.textContent).toContain("~/Desktop/erm");
  expect(root.textContent).not.toContain("No folders saved yet");
  expect(String(mocks.toast.mock.calls[0]?.[0])).toContain("Could not revoke folder access");
});

it("drops the row once the host confirms the record is gone", async () => {
  mocks.recent.mockResolvedValue([grant]);
  mocks.forget.mockResolvedValue(true);

  const root = await mountSection();
  root.querySelector("button")?.click();
  await flush();

  expect(root.textContent).not.toContain("~/Desktop/erm");
  expect(root.textContent).toContain("No folders saved yet");
  expect(mocks.toast).not.toHaveBeenCalled();
});
