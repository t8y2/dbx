export function normalizedAgentRelease(text: string): string | undefined {
  const value = text.trim().replace(/^agents-v/, "");
  return value.length <= 32 && /^\d+\.\d+\.\d+$/.test(value) ? value : undefined;
}

export type DriverInstallTarget = string | { dbType: string; release: string };

// The existing queue stores only database types. Queuing a pinned request would install latest.
export function driverInstallAction(target: DriverInstallTarget, packageBusy: boolean, installing: boolean) {
  if (packageBusy) return "busy";
  if (!installing) return "install";
  return typeof target === "string" ? "queue" : "busy";
}
