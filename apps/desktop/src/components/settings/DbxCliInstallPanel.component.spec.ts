// @vitest-environment happy-dom
import { createApp, nextTick } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n, { previewLocale, restoreLocalePreview } from "@/i18n";
import DbxCliInstallPanel from "./DbxCliInstallPanel.vue";

let unmount: () => void;
beforeEach(() => previewLocale("en"));
afterEach(async () => {
  unmount();
  await restoreLocalePreview();
});

function mount() {
  const root = document.createElement("div");
  const onCopy = vi.fn();
  const onReleases = vi.fn();
  const app = createApp(DbxCliInstallPanel, { copied: "", onCopy, onReleases });
  app.use(i18n);
  app.mount(root);
  unmount = () => app.unmount();
  const select = root.querySelector("select")!;
  async function choose(label: string) {
    select.value = Array.from(select.options).find((option) => option.textContent === label)!.value;
    select.dispatchEvent(new Event("change"));
    await nextTick();
  }
  async function setLocale(locale: "en" | "zh-CN") {
    await previewLocale(locale);
    await nextTick();
  }
  return { root, select, choose, setLocale, onCopy, onReleases };
}

it("keeps CLI commands and copy events intact when switching languages without opening releases", async () => {
  const { root, select, choose, setLocale, onCopy, onReleases } = mount();
  const copy = root.querySelector("button")!;
  const npm = "npm install -g @dbx-app/cli";
  const brew = "brew tap t8y2/tap\nbrew install dbx-cli";
  expect(select.selectedOptions[0]!.textContent).toBe("Install with npm · Node.js ≥ 18.18.0");
  await setLocale("zh-CN");
  expect(select.selectedOptions[0]!.textContent).toBe("使用 npm 安装 · Node.js ≥ 18.18.0");
  expect(select.value).toBe(npm);
  expect(root.querySelector("code")!.textContent).toBe(npm);
  expect(onCopy).not.toHaveBeenCalled();
  copy.click();
  expect(onCopy).toHaveBeenLastCalledWith(`dbx-cli-${npm}`, npm);
  await choose("使用 Homebrew 安装");
  await setLocale("en");
  expect(select.selectedOptions[0]!.textContent).toBe("Install with Homebrew");
  expect(select.value).toBe(brew);
  expect(root.querySelector("code")!.textContent).toBe(brew);
  copy.click();
  expect(onCopy).toHaveBeenLastCalledWith(`dbx-cli-${brew}`, brew);
  expect(onReleases).not.toHaveBeenCalled();
});

it.each([
  ["Linux x64 · glibc", "dbx-cli-linux-x64-gnu.tar.gz"],
  ["Linux ARM64 · glibc", "dbx-cli-linux-arm64-gnu.tar.gz"],
  ["macOS Apple Silicon", "dbx-cli-darwin-arm64.tar.gz"],
  ["macOS Intel", "dbx-cli-darwin-x64.tar.gz"],
  ["Windows x64", "dbx-cli-win32-x64.zip"],
  ["Windows ARM64", "dbx-cli-win32-arm64.zip"],
])("keeps the %s package selected when switching languages and separates copying from release navigation", async (platform, file) => {
  const { root, select, choose, setLocale, onCopy, onReleases } = mount();
  await choose(`Package for ${platform}`);
  expect(root.textContent).toContain("CLI-SHA256SUMS");
  expect(root.querySelectorAll("button")[1]!.textContent?.trim()).toBe("Open GitHub Releases");
  await setLocale("zh-CN");
  expect(select.selectedOptions[0]!.textContent).toBe(`适用于 ${platform} 的安装包`);
  expect(select.value).toBe(file);
  expect(root.querySelector("code")!.textContent).toBe(file);
  expect(onCopy).not.toHaveBeenCalled();
  root.querySelector("button")!.click();
  expect(onCopy).toHaveBeenLastCalledWith(`dbx-cli-${file}`, file);
  expect(onReleases).not.toHaveBeenCalled();
  const releases = root.querySelectorAll("button")[1]!;
  expect(releases.textContent?.trim()).toBe("打开 GitHub 发布页");
  releases.click();
  expect(onReleases).toHaveBeenCalledOnce();
  expect(onReleases).toHaveBeenCalledWith();
  expect(onCopy).toHaveBeenCalledOnce();
  await choose("使用 Homebrew 安装");
  expect(root.textContent).not.toContain("CLI-SHA256SUMS");
  expect(root.querySelectorAll("button")).toHaveLength(1);
});
