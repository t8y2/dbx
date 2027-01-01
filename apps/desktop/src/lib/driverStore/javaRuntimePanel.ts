import type { AgentDriverInfo, DriverStoreUsageItem, JavaRuntimeMode } from "@/lib/backend/tauri";

/**
 * The installed-runtime rows only describe the JDKs Dbx manages itself. Once
 * the user points Dbx at a custom JRE or the system Java, those rows describe
 * something the app is not going to use, and showing them under the selector
 * reads as a contradiction (#13815).
 */
export function showsInstalledJreRows(mode: JavaRuntimeMode | undefined, installedCount: number): boolean {
  return (mode ?? "managed") === "managed" && installedCount > 0;
}

export function managedJreRows(drivers: Pick<AgentDriverInfo, "jre" | "jre_installed">[], usage: DriverStoreUsageItem[] = []) {
  const rows = new Map<string, boolean>();
  for (const driver of drivers) {
    if (driver.jre && !rows.has(driver.jre)) rows.set(driver.jre, driver.jre_installed);
  }
  // Keep isolated runtimes removable after the last dependent driver switches
  // back to a native build. A driver's health check takes priority over disk usage.
  for (const { id } of usage) {
    if (/^pinned-\d+\.\d+\.\d+-[a-zA-Z0-9_.-]+$/.test(id) && !rows.has(id)) rows.set(id, true);
  }
  return [...rows.entries()].map(([key, installed]) => ({ key, installed })).sort((a, b) => b.key.localeCompare(a.key));
}
