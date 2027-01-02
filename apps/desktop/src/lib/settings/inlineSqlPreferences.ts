export interface InlineSqlPreferences {
  enabled: boolean;
  delay: number;
  acceptKey: "Tab" | "Mod-ArrowRight";
}
export function normalizeInlineSqlPreferences(value?: Partial<InlineSqlPreferences> | null): InlineSqlPreferences {
  return { enabled: value?.enabled === true, delay: typeof value?.delay === "number" && Number.isFinite(value.delay) ? Math.max(250, Math.min(5000, Math.round(value.delay))) : 700, acceptKey: value?.acceptKey === "Mod-ArrowRight" ? "Mod-ArrowRight" : "Tab" };
}
