import { describe, expect, it } from "vitest";

import { normalizeEditorSettings } from "@/stores/settingsStore";

describe("normalizeEditorSettings", () => {
  it("preserves the existing Enter mode when applying only the compact display preference", () => {
    const existing = normalizeEditorSettings({ completionEnterMode: "always" });
    expect(normalizeEditorSettings({ compactSqlCompletionSources: false }, existing)).toMatchObject({ completionEnterMode: "always", compactSqlCompletionSources: false });
  });

  it("selects the first completion candidate by default and preserves the opt-out", () => {
    expect(normalizeEditorSettings({}).selectFirstCompletionOnOpen).toBe(true);
    expect(normalizeEditorSettings({ selectFirstCompletionOnOpen: true }).completionEnterMode).toBe("manual");
    expect(normalizeEditorSettings({ selectFirstCompletionOnOpen: false }).completionEnterMode).toBe("manual");
    expect(normalizeEditorSettings({ completionEnterMode: "unknown" } as any).completionEnterMode).toBe("manual");
    for (const completionEnterMode of ["manual", "always", "newline"] as const) {
      expect(normalizeEditorSettings({ completionEnterMode }).completionEnterMode).toBe(completionEnterMode);
    }
    expect(normalizeEditorSettings({ selectFirstCompletionOnOpen: true }).selectFirstCompletionOnOpen).toBe(true);
    expect(normalizeEditorSettings({ selectFirstCompletionOnOpen: false }).selectFirstCompletionOnOpen).toBe(false);
    expect(normalizeEditorSettings({ selectFirstCompletionOnOpen: "true" } as any).selectFirstCompletionOnOpen).toBe(true);
  });
});
