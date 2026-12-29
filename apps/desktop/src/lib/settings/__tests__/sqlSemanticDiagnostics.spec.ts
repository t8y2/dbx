import { describe, expect, it } from "vitest";
import { DEFAULT_EDITOR_SETTINGS, normalizeEditorSettings } from "@/stores/settingsStore";
import { sqlDiagnosticsPolicy, sqlDiagnosticsModeForSwitch } from "../sqlSemanticDiagnostics";

describe("SQL diagnostic switches", () => {
  it.each([
    ["auto", true, false, "disabled"],
    ["enabled", true, true, "disabled"],
    ["disabled", false, false, "enabled"],
  ] as const)("keeps the editor, settings and toolbar in sync for %s", (mode, active, full, next) => {
    const settings = normalizeEditorSettings({ sqlSemanticDiagnosticsMode: mode, sqlSemanticDiagnosticsEnabled: !active });
    const policy = sqlDiagnosticsPolicy(settings.sqlSemanticDiagnosticsMode);
    expect(policy).toEqual({ active, full });
    expect(settings.sqlSemanticDiagnosticsEnabled).toBe(active);
    expect(sqlDiagnosticsModeForSwitch(!policy.active)).toBe(next);
  });

  it("starts with local warnings and disables them in one click", () => {
    expect(DEFAULT_EDITOR_SETTINGS.sqlSemanticDiagnosticsMode).toBe("auto");
    expect(DEFAULT_EDITOR_SETTINGS.sqlSemanticDiagnosticsEnabled).toBe(true);
    expect(sqlDiagnosticsModeForSwitch(!DEFAULT_EDITOR_SETTINGS.sqlSemanticDiagnosticsEnabled)).toBe("disabled");
  });

  it("still honors a legacy explicit opt-out", () => {
    expect(normalizeEditorSettings({ sqlSemanticDiagnosticsEnabled: false }).sqlSemanticDiagnosticsMode).toBe("disabled");
  });
});
