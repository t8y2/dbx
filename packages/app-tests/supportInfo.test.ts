import { strict as assert } from "node:assert";
import { test } from "vitest";
import { buildAppSupportInfoRows, formatAppSupportInfoForClipboard, formatSupportInfoOperatingSystem, normalizeSupportInfoVersion, windowsMarketingName } from "../../apps/desktop/src/lib/app/supportInfo.ts";
import type { AppSupportInfoLabels } from "../../apps/desktop/src/lib/app/supportInfo.ts";
import type { AppSupportInfo } from "../../apps/desktop/src/lib/backend/tauri.ts";

const labels: AppSupportInfoLabels = {
  appVersion: "DBX Version",
  runtime: "Runtime",
  runtimeDesktop: "Desktop",
  runtimeWeb: "Web",
  operatingSystem: "Operating System",
  architecture: "Architecture",
  desktopEnvironment: "Desktop Environment",
  userAgent: "User agent",
  databaseTypes: "Database types",
  localDriverVersions: "Drivers",
  aiProviders: "AI providers",
  unknown: "Unknown",
};

test("normalizes support info versions with a single v prefix", () => {
  assert.equal(normalizeSupportInfoVersion("0.5.50", labels.unknown), "v0.5.50");
  assert.equal(normalizeSupportInfoVersion("v0.5.50", labels.unknown), "v0.5.50");
  assert.equal(normalizeSupportInfoVersion("V0.5.50", labels.unknown), "v0.5.50");
});

test("support info rows use stable fallback values", () => {
  const info: AppSupportInfo = {
    appVersion: "",
    runtime: "desktop",
    osName: "",
    osVersion: null,
    arch: "",
  };

  assert.deepEqual(
    buildAppSupportInfoRows(info, labels).map((row) => row.value),
    ["Unknown", "Desktop", "Unknown", "Unknown"],
  );
});

test("formats support info clipboard text in stable issue-friendly order", () => {
  const info: AppSupportInfo = {
    appVersion: "0.5.50",
    runtime: "desktop",
    osName: "macOS",
    osVersion: "15.5",
    arch: "aarch64",
  };

  assert.equal(formatAppSupportInfoForClipboard(info, labels), ["DBX Version: v0.5.50", "Runtime: Desktop", "Operating System: macOS 15.5", "Architecture: aarch64"].join("\n"));
});

test("copies the Linux desktop alongside the existing diagnostics without adding a settings card", () => {
  const info: AppSupportInfo = {
    appVersion: "0.6.82",
    runtime: "desktop",
    osName: "Ubuntu 26.04.1 LTS",
    osVersion: "26.04",
    arch: "x86_64",
    desktopEnvironment: "GNOME",
    userAgent: "WebKit",
  };
  assert.equal(buildAppSupportInfoRows(info, labels).length, 4);
  assert.equal(
    formatAppSupportInfoForClipboard(info, labels),
    [
      "DBX Version: v0.6.82",
      "Runtime: Desktop",
      "Operating System: Ubuntu 26.04.1 LTS",
      "Architecture: x86_64",
      "Desktop Environment: GNOME",
      "User agent: WebKit",
    ].join("\n"),
  );
});

test("uses the localized fallback for an undetected desktop and omits the field on web", () => {
  const info: AppSupportInfo = { appVersion: "0.6.82", runtime: "desktop", osName: "Linux", arch: "x86_64" };
  const zh = { ...labels, desktopEnvironment: "桌面环境", unknown: "未知" };
  assert.match(formatAppSupportInfoForClipboard({ ...info, desktopEnvironment: null }, zh), /桌面环境: 未知$/);
  assert.doesNotMatch(formatAppSupportInfoForClipboard({ ...info, runtime: "web", desktopEnvironment: "GNOME" }, zh), /桌面环境/);
});

test.each([
  ["Ubuntu 26.04.1 LTS", "26.04", "Ubuntu 26.04.1 LTS"],
  ["Debian GNU/Linux 12 (bookworm)", "12", "Debian GNU/Linux 12 (bookworm)"],
  ["Debian GNU/Linux 12 (bookworm)", "12 (bookworm)", "Debian GNU/Linux 12 (bookworm)"],
  ["Fedora Linux 43 (Workstation Edition)", "43", "Fedora Linux 43 (Workstation Edition)"],
  ["Alpine Linux v3.21", "3.21", "Alpine Linux v3.21"],
  ["Alpine Linux v3.21", "3.21.3", "Alpine Linux v3.21"],
  ["Example Linux v2.1", "v2.1", "Example Linux v2.1"],
  ["Arch Linux", null, "Arch Linux"],
  ["openSUSE Leap", "15.6", "openSUSE Leap 15.6"],
  ["Example Linux 142", "42", "Example Linux 142 42"],
  ["Example Linux 4", "4.10", "Example Linux 4 4.10"],
  ["Example Linux 4.10", "4.1", "Example Linux 4.10 4.1"],
  ["Example Linux 4.1", "4.10", "Example Linux 4.1 4.10"],
])("shows the release once in both settings and copied support info for %s with version %s", (osName, osVersion, expected) => {
  const info: AppSupportInfo = { appVersion: "0.6.82", runtime: "desktop", osName, osVersion, arch: "x86_64" };
  assert.equal(buildAppSupportInfoRows(info, labels).find((row) => row.key === "operatingSystem")?.value, expected);
  assert.ok(formatAppSupportInfoForClipboard(info, labels).split("\n").includes(`Operating System: ${expected}`));
});

test("maps Windows kernel build to its marketing name", () => {
  assert.equal(windowsMarketingName("10.0.26200.9457"), "Windows 11");
  assert.equal(windowsMarketingName("10.0.22000.1"), "Windows 11");
  assert.equal(windowsMarketingName("10.0.19045.5011"), "Windows 10");
  assert.equal(windowsMarketingName("6.1.7601"), null);
  assert.equal(windowsMarketingName(""), null);
  assert.equal(windowsMarketingName("10.0"), null);
});

test("shows Windows marketing name while keeping the raw build for diagnostics", () => {
  assert.equal(formatSupportInfoOperatingSystem({ appVersion: "0.6.22", runtime: "desktop", osName: "Windows", osVersion: "10.0.26200.9457", arch: "x86_64" }, labels.unknown), "Windows 11 (10.0.26200.9457)");
  assert.equal(formatSupportInfoOperatingSystem({ appVersion: "0.6.22", runtime: "desktop", osName: "Windows", osVersion: "10.0.19045.5011", arch: "x64" }, labels.unknown), "Windows 10 (10.0.19045.5011)");
});

test("leaves non-10.0 Windows and other platforms unchanged", () => {
  assert.equal(formatSupportInfoOperatingSystem({ appVersion: "x", runtime: "desktop", osName: "Windows", osVersion: "6.1.7601", arch: "x86" }, labels.unknown), "Windows 6.1.7601");
  assert.equal(formatSupportInfoOperatingSystem({ appVersion: "x", runtime: "desktop", osName: "macOS", osVersion: "15.5", arch: "aarch64" }, labels.unknown), "macOS 15.5");
});

test("Kylin clipboard identifies the package and loaded libraries even without APT", () => {
  const info: AppSupportInfo = {
    appVersion: "0.6.84",
    runtime: "desktop",
    osName: "UOS 20",
    arch: "x86_64",
    kylin: { glibc: "2.28", gtk: "3.24.24", webkit: "2.38.6" },
  };
  const text = formatAppSupportInfoForClipboard(info, labels);
  assert.deepEqual(text.split("\n").slice(4), ["DEB: dbx-kylin (amd64)", "glibc: 2.28", "GTK: 3.24.24", "WebKitGTK 4.0: 2.38.6"]);
  const packages = ["libgtk-3-0 Installed=3.24.24-4", "libgtk-3-0 Candidate=3.24.24-5"];
  const arm = formatAppSupportInfoForClipboard({ ...info, arch: "aarch64", kylin: { ...info.kylin!, packages } }, labels);
  assert.ok(arm.includes("DEB: dbx-kylin (arm64)"));
  assert.ok(arm.endsWith("APT: " + packages.join("; ")));
  assert.doesNotMatch(formatAppSupportInfoForClipboard({ ...info, kylin: undefined }, labels), /dbx-kylin|glibc|WebKitGTK|APT:/);
});
