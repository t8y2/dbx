import type { McpServerStatus } from "@/lib/backend/tauri";

let mcpStatusRequestSequence = 0;
let latestMcpStatusRequestId = 0;

export function beginMcpStatusRequest(): number {
  latestMcpStatusRequestId = ++mcpStatusRequestSequence;
  return latestMcpStatusRequestId;
}

export function isLatestMcpStatusRequest(requestId: number): boolean {
  return requestId === latestMcpStatusRequestId;
}

export function mcpUpdateAvailability(status: McpServerStatus): boolean | null {
  if (!status.installed) return false;
  if (!status.current_version || !status.latest_version) return null;
  return status.update_available;
}

/** Command that replaces an in-app MCP update when a package manager owns it. */
export function mcpUpdateBlockedBySource(status: McpServerStatus | null): string | null {
  return status?.installation_source === "scoop" ? status.update_command : null;
}

// The desktop installer pins this exact release. The manual scripts are
// copy-only; never interpolate unvalidated registry data into a shell command.
export function windowsMcpTarget(status: McpServerStatus | null): string | undefined {
  const version = status?.latest_version;
  return status?.windows_native_platform && version && /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/.test(version) ? version : undefined;
}

export function windowsMcpCmd(status: McpServerStatus | null): string | undefined {
  const version = windowsMcpTarget(status);
  return version && status?.windows_native_platform === "win32-x64" ? `curl.exe -q -fsSL --proto "=https" --proto-redir "=https" https://dbxio.com/install-mcp.cmd -o install-mcp.cmd && .\\install-mcp.cmd ${version}` : undefined;
}

export function verifiedNativeTarget(status: McpServerStatus | null, target: string): boolean {
  if (!status?.installed || status.installation_source !== "native" || !status.current_version) return false;
  const current = status.current_version;
  if (!/^\d+\.\d+\.\d+$/.test(current)) return false;
  const actual = current.split(".").map(Number);
  const expected = target.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (actual[i] !== expected[i]) return actual[i] > expected[i];
  }
  return true;
}

// Ordinary refreshes share the current request. Verification must observe a
// request started after installation, even if the user refreshed mid-update.
export function createMcpStatusRefresh(load: () => Promise<void>) {
  let pending: Promise<void> | undefined;
  function refreshMcpStatus() {
    pending ??= load().finally(() => {
      pending = undefined;
    });
    return pending;
  }
  async function refreshAfterInstall() {
    await pending;
    await refreshMcpStatus();
  }
  return { refreshMcpStatus, refreshAfterInstall };
}
