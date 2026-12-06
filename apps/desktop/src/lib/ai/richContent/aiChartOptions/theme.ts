/**
 * Theme helpers shared by every option builder.
 *
 * Kept tiny and separate so each family module has no cross-imports.
 */

import type { AiChartTheme } from "@/lib/ai/richContent/aiChartShared";

export function chartTextStyle(theme: AiChartTheme, baseSize = 13) {
  return { fontFamily: theme.fontFamily, fontSize: Math.round(((theme.fontSize ?? 13) * baseSize) / 13) };
}

export function axisLabelStyle(theme: AiChartTheme) {
  return { ...chartTextStyle(theme, 12), color: axisLabelColor(theme) };
}

export function axisLabelColor(theme: AiChartTheme): string {
  return theme.isDark ? "#aaa" : "#666";
}

export function legendTextStyle(theme: AiChartTheme) {
  return { ...chartTextStyle(theme), color: theme.isDark ? "#ccc" : "#333" };
}

/** Chart title option, or `undefined` when the spec carries no title. */
export function chartTitleOption(title: string | undefined, theme: AiChartTheme) {
  if (!title) return undefined;
  return { text: title, left: "center" as const, textStyle: { color: theme.isDark ? "#ccc" : "#333", ...chartTextStyle(theme) } };
}
