import assert from "node:assert/strict";
import { test } from "vitest";

import { createInstallOptions } from "./downloadLinks";

test("Windows downloads include standard, offline, and Windows 7 installers", () => {
  const windowsOptions = createInstallOptions("cn", "0.5.82").filter((option) => option.id.startsWith("windows"));

  assert.deepEqual(
    windowsOptions.map(({ id, iconId, label, description, driverLinkLabel, descriptionSuffix, badge, href }) => ({
      id,
      iconId,
      label,
      description,
      driverLinkLabel,
      descriptionSuffix,
      badge,
      href,
    })),
    [
      {
        id: "windows",
        iconId: "windows",
        label: "Windows 10/11 (x64)",
        description: "标准在线安装包",
        driverLinkLabel: undefined,
        descriptionSuffix: undefined,
        badge: "推荐",
        href: "https://dl.dbxio.com/releases/v0.5.82/DBX_0.5.82_x64-setup.exe?v=0.5.82",
      },
      {
        id: "windows-offline",
        iconId: "windows",
        label: "Windows10内网环境安装包",
        description: "内置 WebView2 离线运行库 · 不含",
        driverLinkLabel: "数据库离线驱动",
        descriptionSuffix: undefined,
        badge: "内网",
        href: "https://dl.dbxio.com/releases/v0.5.82/DBX_0.5.82_x64-offline-setup.exe?v=0.5.82",
      },
      {
        id: "windows-7-offline",
        iconId: "windows-legacy",
        label: "Windows 7 / Server\u00a02008\u00a0R2 及以上",
        description: "内置 WebView2 离线运行库 · 不含",
        driverLinkLabel: "数据库离线驱动",
        descriptionSuffix: undefined,
        badge: "旧系统",
        href: "https://dl.dbxio.com/releases/v0.5.82/DBX_0.5.82_x64-win7-server2008r2-offline-setup.exe?v=0.5.82",
      },
    ],
  );
});

test("all downloads use immutable versioned release paths", () => {
  const options = createInstallOptions("en", "0.5.82");

  assert.equal(options.length, 9);
  assert.ok(options.every((option) => option.href.startsWith("https://dl.dbxio.com/releases/v0.5.82/DBX_0.5.82_")));
  assert.ok(options.every((option) => !option.href.includes("/releases/latest/")));
});

test("browser static package opens one guide with both architecture downloads", () => {
  const options = createInstallOptions("cn", "0.6.0").filter((option) => option.id === "linux-browser");

  assert.deepEqual(
    options.map(({ id, iconId, label, href, linuxDownloads }) => ({ id, iconId, label, href, linuxDownloads })),
    [
      {
        id: "linux-browser",
        iconId: "linux",
        label: "Linux 浏览器版",
        href: "https://dl.dbxio.com/releases/v0.6.0/DBX_0.6.0_x64-browser-static.tar.gz?v=0.6.0",
        linuxDownloads: [
          {
            arch: "x64",
            href: "https://dl.dbxio.com/releases/v0.6.0/DBX_0.6.0_x64-browser-static.tar.gz?v=0.6.0",
          },
          {
            arch: "arm64",
            href: "https://dl.dbxio.com/releases/v0.6.0/DBX_0.6.0_arm64-browser-static.tar.gz?v=0.6.0",
          },
        ],
      },
    ],
  );
});

test("channel releases link into their immutable stable directory by release tag", () => {
  const options = createInstallOptions("en", "0.6.63", "v0.6.63-beta.20261101.3");

  assert.ok(options.every((option) => option.href.startsWith("https://dl.dbxio.com/releases/stable/v0.6.63-beta.20261101.3/DBX_0.6.63_")));
  assert.equal(options.find((option) => option.id === "linux")?.href, "https://dl.dbxio.com/releases/stable/v0.6.63-beta.20261101.3/DBX_0.6.63_amd64.AppImage?v=0.6.63");
});

test("a release tag outside the published tag formats falls back to the versioned directory", () => {
  const options = createInstallOptions("en", "0.6.63", "../latest");

  assert.ok(options.every((option) => option.href.startsWith("https://dl.dbxio.com/releases/v0.6.63/DBX_0.6.63_")));
});

test("standard Linux DEBs use the promoted release directory and Debian architecture names", () => {
  for (const lang of ["cn", "en"] as const) {
    const option = createInstallOptions(lang, "0.6.81", "v0.6.81").find((item) => item.id === "linux-deb");
    assert.equal(option?.action, "instructions");
    assert.match(option?.description ?? "", /glibc.*2\.28/);
    assert.deepEqual(option?.linuxDownloads, [
      { arch: "x64", href: "https://dl.dbxio.com/releases/stable/v0.6.81/DBX_0.6.81_amd64.deb?v=0.6.81" },
      { arch: "arm64", href: "https://dl.dbxio.com/releases/stable/v0.6.81/DBX_0.6.81_arm64.deb?v=0.6.81" },
    ]);
  }
});
