import type { Locale } from "@/i18n";

export interface LocaleOption {
  value: Locale;
  label: string;
}

export const LOCALE_OPTIONS: LocaleOption[] = [
  { value: "en", label: "English" },
  { value: "az", label: "Azərbaycan" },
  { value: "es", label: "Español" },
  { value: "fr", label: "Français" },
  { value: "id", label: "Bahasa Indonesia" },
  { value: "it", label: "Italiano" },
  { value: "ja", label: "日本語" },
  { value: "ko", label: "한국어" },
  { value: "pt-BR", label: "Português" },
  { value: "pl", label: "Polski" },
  { value: "ru", label: "Русский" },
  { value: "th", label: "ภาษาไทย" },
  { value: "tr", label: "Türkçe" },
  { value: "zh-CN", label: "简体中文" },
  { value: "zh-TW", label: "繁體中文" },
];
