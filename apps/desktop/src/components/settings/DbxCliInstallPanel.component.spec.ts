// @vitest-environment happy-dom
import { createApp, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, expect, it, vi } from "vitest";
import en from "@/i18n/locales/en";
import DbxCliInstallPanel from "./DbxCliInstallPanel.vue";

let unmount: () => void;
afterEach(() => unmount());

function mount() {
  const root = document.createElement("div");
  const onCopy = vi.fn();
  const onReleases = vi.fn();
  const app = createApp(DbxCliInstallPanel, { copied: "", onCopy, onReleases });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(root);
  unmount = () => app.unmount();
  const select = root.querySelector("select")!;
  async function choose(label: string) {
    select.value = Array.from(select.options).find((option) => option.textContent === label)!.value;
    select.dispatchEvent(new Event("change"));
    await nextTick();
  }
  return { root, choose, onCopy, onReleases };
}

it("copies CLI package manager commands without opening a release or installing MCP", async () => {
  const { root, choose, onCopy, onReleases } = mount();
  const copy = root.querySelector("button")!;
  expect(onCopy).not.toHaveBeenCalled();
  copy.click();
  expect(onCopy).toHaveBeenLastCalledWith(expect.any(String), "npm install -g @dbx-app/cli");
  await choose("Homebrew");
  copy.click();
  expect(onCopy).toHaveBeenLastCalledWith(expect.any(String), "brew tap t8y2/tap\nbrew install dbx-cli");
  expect(onReleases).not.toHaveBeenCalled();
});

it("keeps release navigation separate from copying the target OS and architecture's package name", async () => {
  const { root, choose, onCopy, onReleases } = mount();
  for (const [label, file] of [
    ["Linux x64 · glibc", "dbx-cli-linux-x64-gnu.tar.gz"],
    ["Linux ARM64 · glibc", "dbx-cli-linux-arm64-gnu.tar.gz"],
    ["macOS Apple Silicon", "dbx-cli-darwin-arm64.tar.gz"],
    ["macOS Intel", "dbx-cli-darwin-x64.tar.gz"],
    ["Windows x64", "dbx-cli-win32-x64.zip"],
    ["Windows ARM64", "dbx-cli-win32-arm64.zip"],
  ] as const) {
    await choose(label);
    expect(root.textContent).toContain("CLI-SHA256SUMS");
    root.querySelector("button")!.click();
    expect(onCopy).toHaveBeenLastCalledWith(expect.any(String), file);
  }
  expect(onReleases).not.toHaveBeenCalled();
  root.querySelectorAll("button")[1]!.click();
  expect(onReleases).toHaveBeenCalledOnce();
  await choose("Homebrew");
  expect(root.textContent).not.toContain("CLI-SHA256SUMS");
  expect(root.querySelectorAll("button")).toHaveLength(1);
});
