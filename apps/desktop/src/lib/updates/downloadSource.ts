import { localePreference } from "@/i18n/localePreference";
import type { UpdateDownloadSource } from "@/stores/settingsStore";

export function normalizeUpdateDownloadSource(value: unknown): UpdateDownloadSource {
  // Keep saved preferences, including the former mainland mirror.
  if (value === "cnb" || value === "atomgit") return "cnb";
  if (value === "official") return "official";
  const locale = localePreference.value;
  return locale === "zh-CN" || locale === "zh-TW" ? "cnb" : "official";
}
