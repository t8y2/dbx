import type { AppSupportInfo } from "@/lib/backend/tauri";
import { displayAppVersion } from "@/lib/app/promotedBuild";

export interface AppSupportInfoLabels {
  appVersion: string;
  runtime: string;
  runtimeDesktop: string;
  runtimeWeb: string;
  operatingSystem: string;
  architecture: string;
  desktopEnvironment: string;
  userAgent: string;
  databaseTypes: string;
  localDriverVersions: string;
  aiProviders: string;
  unknown: string;
}

export interface AppSupportInfoRow {
  key: keyof Pick<AppSupportInfoLabels, "appVersion" | "runtime" | "operatingSystem" | "architecture">;
  label: string;
  value: string;
}

export function normalizeSupportInfoVersion(version: string | null | undefined, unknownLabel: string): string {
  const trimmed = version?.trim();
  if (!trimmed) return unknownLabel;
  return trimmed.startsWith("v") || trimmed.startsWith("V") ? `v${trimmed.slice(1)}` : `v${trimmed}`;
}

export function formatSupportInfoRuntime(runtime: AppSupportInfo["runtime"], labels: AppSupportInfoLabels): string {
  if (runtime === "desktop") return labels.runtimeDesktop;
  if (runtime === "web") return labels.runtimeWeb;
  return labels.unknown;
}

/**
 * Map a Windows NT kernel version (`major.minor.build[.ubr]`) to its marketing name.
 *
 * Windows 11 still reports kernel `10.0.x`; the build number is what distinguishes it
 * (build >= 22000 is Windows 11). Returns null for non-`10.0` versions (e.g. legacy 6.x)
 * so callers keep the raw string instead of guessing.
 */
export function windowsMarketingName(version: string | null | undefined): string | null {
  const trimmed = version?.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(".");
  if (parts.length < 3) return null;
  const major = Number(parts[0]);
  const build = Number(parts[2]);
  if (!Number.isInteger(major) || !Number.isInteger(build)) return null;
  if (major !== 10) return null;
  return build >= 22000 ? "Windows 11" : "Windows 10";
}

// PRETTY_NAME can include a patch level missing from VERSION_ID (Ubuntu)
// or omit it (Alpine). A major alone must not hide a more precise minor.
function osNameIncludesVersion(name: string, version: string): boolean {
  const id = version
    .toLowerCase()
    .replace(/^v(?=\d)/, "")
    .split(/\s+/, 1)[0];
  return name
    .toLowerCase()
    .split(/[\s(),/]+/)
    .some((token) => {
      const release = token.replace(/^v(?=\d)/, "");
      if (release === id || release.startsWith(`${id}.`) || release.startsWith(`${id}-`)) return true;
      return /^\d+\.\d+$/.test(release) && id.startsWith(`${release}.`);
    });
}

export function formatSupportInfoOperatingSystem(info: AppSupportInfo, unknownLabel: string): string {
  const name = info.osName?.trim();
  const version = info.osVersion?.trim();
  if (!name && !version) return unknownLabel;
  if (name?.toLowerCase() === "windows") {
    const marketing = windowsMarketingName(version);
    if (marketing) return version ? `${marketing} (${version})` : marketing;
  }
  if (name && version && osNameIncludesVersion(name, version)) return name;
  return [name, version].filter(Boolean).join(" ");
}

export function formatSupportInfoDesktopEnvironment(info: AppSupportInfo, labels: AppSupportInfoLabels): string | null {
  if (info.runtime !== "desktop" || info.desktopEnvironment === undefined) return null;
  return `${labels.desktopEnvironment}: ${info.desktopEnvironment?.trim() || labels.unknown}`;
}

export function collectBrowserSupportInfo(): string {
  return typeof navigator === "undefined" ? "" : navigator.userAgent?.trim() || "";
}

export function buildAppSupportInfoRows(info: AppSupportInfo, labels: AppSupportInfoLabels): AppSupportInfoRow[] {
  return [
    {
      key: "appVersion",
      label: labels.appVersion,
      value: normalizeSupportInfoVersion(displayAppVersion(info.appVersion), labels.unknown),
    },
    {
      key: "runtime",
      label: labels.runtime,
      value: formatSupportInfoRuntime(info.runtime, labels),
    },
    {
      key: "operatingSystem",
      label: labels.operatingSystem,
      value: formatSupportInfoOperatingSystem(info, labels.unknown),
    },
    {
      key: "architecture",
      label: labels.architecture,
      value: info.arch?.trim() || labels.unknown,
    },
  ];
}

export function formatAppSupportInfoForClipboard(info: AppSupportInfo, labels: AppSupportInfoLabels): string {
  // Bug reports need the exact build, so a promoted beta keeps its build number
  // next to the stable version shown elsewhere.
  const rows = buildAppSupportInfoRows(info, labels).map((row) => {
    const buildVersion = info.appVersion?.trim();
    const showsBuild = row.key === "appVersion" && buildVersion && row.value !== normalizeSupportInfoVersion(buildVersion, labels.unknown);
    return `${row.label}: ${showsBuild ? `${row.value} (${buildVersion})` : row.value}`;
  });
  const desktop = formatSupportInfoDesktopEnvironment(info, labels);
  if (desktop) rows.push(desktop);
  const extraRows: Array<[string, string | null | undefined]> = [];
  if (info.kylin) {
    const { glibc, gtk, webkit, packages } = info.kylin;
    const debArch = info.arch === "x86_64" ? "amd64" : info.arch === "aarch64" ? "arm64" : info.arch;
    extraRows.push(["DEB", `dbx-kylin (${debArch})`], ["glibc", glibc], ["GTK", gtk], ["WebKitGTK 4.0", webkit]);
    if (packages?.length) extraRows.push(["APT", packages.join("; ")]);
  }
  if (info.userAgent?.trim()) extraRows.push([labels.userAgent, info.userAgent]);
  if (info.databaseTypes?.length) extraRows.push([labels.databaseTypes, info.databaseTypes.join(", ")]);
  if (info.localDriverVersions?.length) {
    extraRows.push([labels.localDriverVersions, info.localDriverVersions.map((driver) => `${driver.dbType} ${driver.version}`).join(", ")]);
  }
  if (info.aiProviders?.length) extraRows.push([labels.aiProviders, info.aiProviders.join(", ")]);
  return rows.concat(extraRows.map(([label, value]) => `${label}: ${value?.trim() || labels.unknown}`)).join("\n");
}
