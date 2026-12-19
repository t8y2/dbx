import type { DocsLang } from "./i18n";

export type InstallLang = DocsLang;
export type LinuxArch = "x64" | "arm64";

export type LinuxDownload = {
  arch: LinuxArch;
  href: string;
};

export type InstallOption = {
  id: string;
  iconId: string;
  label: string;
  description?: string;
  driverLinkLabel?: string;
  descriptionSuffix?: string;
  badge?: string;
  href: string;
  action?: "download" | "instructions";
  linuxDownloads?: LinuxDownload[];
};

type DownloadArtifact = {
  id: string;
  iconId: string;
  labels: Record<InstallLang, string>;
  descriptions?: Record<InstallLang, string>;
  driverLinkLabels?: Record<InstallLang, string>;
  descriptionSuffixes?: Record<InstallLang, string>;
  badges?: Record<InstallLang, string>;
  suffix: string;
  action?: "download" | "instructions";
  linuxSuffixes?: Record<LinuxArch, string>;
};

const DOWNLOAD_BASE_URL = "https://dl.dbxio.com/releases";

const downloadArtifacts: DownloadArtifact[] = [
  {
    id: "macos-arm",
    iconId: "macos-arm",
    labels: { en: "For macOS (Apple Silicon)", cn: "适用于 macOS (Apple Silicon)" },
    suffix: "arm64.dmg",
  },
  {
    id: "macos-intel",
    iconId: "macos-intel",
    labels: { en: "For macOS (Intel)", cn: "适用于 macOS (Intel)" },
    suffix: "x64.dmg",
  },
  {
    id: "windows",
    iconId: "windows",
    labels: { en: "Windows 10/11 (x64)", cn: "Windows 10/11 (x64)" },
    descriptions: { en: "Standard online installer", cn: "标准在线安装包" },
    badges: { en: "Recommended", cn: "推荐" },
    suffix: "x64-setup.exe",
  },
  {
    id: "windows-offline",
    iconId: "windows",
    labels: { en: "Windows 10 intranet environment installer", cn: "Windows10内网环境安装包" },
    descriptions: { en: "Includes WebView2 offline runtime · Does not include", cn: "内置 WebView2 离线运行库 · 不含" },
    driverLinkLabels: { en: "offline database drivers", cn: "数据库离线驱动" },
    badges: { en: "Intranet", cn: "内网" },
    suffix: "x64-offline-setup.exe",
  },
  {
    id: "windows-7-offline",
    iconId: "windows-legacy",
    labels: {
      en: "Windows 7 / Server\u00a02008\u00a0R2+",
      cn: "Windows 7 / Server\u00a02008\u00a0R2 及以上",
    },
    descriptions: { en: "Includes WebView2 offline runtime · Does not include", cn: "内置 WebView2 离线运行库 · 不含" },
    driverLinkLabels: { en: "offline database drivers", cn: "数据库离线驱动" },
    badges: { en: "Legacy", cn: "旧系统" },
    suffix: "x64-win7-server2008r2-offline-setup.exe",
  },
  {
    id: "linux",
    iconId: "linux",
    labels: { en: "Linux x64 · AppImage", cn: "Linux x64 · AppImage" },
    suffix: "amd64.AppImage",
  },
  {
    id: "linux-arm",
    iconId: "linux-arm",
    labels: { en: "Linux ARM64 · AppImage", cn: "Linux ARM64 · AppImage" },
    suffix: "arm64.AppImage",
  },
  {
    id: "linux-deb",
    iconId: "linux",
    labels: { en: "Linux DEB · Kylin / UOS", cn: "Linux DEB · 麒麟 / 统信 UOS" },
    descriptions: { en: "Standard or compatibility build (glibc ≥ 2.28)", cn: "标准版 / 信创版（信创版最低 glibc 2.28）" },
    suffix: "amd64.deb",
    action: "instructions",
    linuxSuffixes: { x64: "amd64.deb", arm64: "arm64.deb" },
  },
  {
    id: "linux-browser",
    iconId: "linux",
    labels: { en: "Linux browser package", cn: "Linux 浏览器版" },
    descriptions: { en: "For older glibc or missing desktop libraries", cn: "适合 glibc 过低或缺少桌面依赖的系统" },
    badges: { en: "Guide", cn: "安装说明" },
    suffix: "x64-browser-static.tar.gz",
    action: "instructions",
    linuxSuffixes: {
      x64: "x64-browser-static.tar.gz",
      arm64: "arm64-browser-static.tar.gz",
    },
  },
];

const RELEASE_TAG_PATTERN = /^v\d+\.\d+\.\d+(-beta\.\d{8}\.\d+)?$/;

// Stable packages are published once under releases/stable/<release_tag>/. A
// promoted beta is republished under its plain vX.Y.Z tag; releases promoted
// earlier keep their beta tag there. Package files are always named by the plain
// version. Releases from before channels have no release_tag and live in
// releases/v<version>/.
function releaseDirectory(version: string, releaseTag?: string) {
  return releaseTag && RELEASE_TAG_PATTERN.test(releaseTag) ? `stable/${releaseTag}` : `v${version}`;
}

export function createInstallOptions(lang: InstallLang, version: string, releaseTag?: string): InstallOption[] {
  const directory = releaseDirectory(version, releaseTag);
  return downloadArtifacts.map((artifact) => ({
    id: artifact.id,
    iconId: artifact.iconId,
    label: artifact.labels[lang],
    description: artifact.descriptions?.[lang],
    driverLinkLabel: artifact.driverLinkLabels?.[lang],
    descriptionSuffix: artifact.descriptionSuffixes?.[lang],
    badge: artifact.badges?.[lang],
    href: `${DOWNLOAD_BASE_URL}/${directory}/DBX_${version}_${artifact.suffix}?v=${version}`,
    action: artifact.action ?? "download",
    linuxDownloads: artifact.linuxSuffixes
      ? Object.entries(artifact.linuxSuffixes).map(([arch, suffix]) => ({
          arch: arch as LinuxArch,
          href: `${DOWNLOAD_BASE_URL}/${directory}/DBX_${version}_${suffix}?v=${version}`,
        }))
      : undefined,
  }));
}
