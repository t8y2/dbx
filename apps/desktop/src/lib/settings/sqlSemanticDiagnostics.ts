import type { SqlSemanticDiagnosticsMode } from "@/stores/settingsStore";

// Auto runs only local duplicate-label checks. Metadata and parser requests
// require an explicit opt-in, even though the switch is active in both modes.
export function sqlDiagnosticsPolicy(mode: SqlSemanticDiagnosticsMode) {
  return { active: mode !== "disabled", full: mode === "enabled" };
}

export function sqlDiagnosticsModeForSwitch(checked: boolean): SqlSemanticDiagnosticsMode {
  return checked ? "enabled" : "disabled";
}
