import assert from "node:assert/strict";
import { test } from "vitest";

import { mcpUpdateBlockedBySource } from "../../apps/desktop/src/lib/mcp/mcpUpdateStatus.ts";
import type { McpServerStatus } from "../../apps/desktop/src/lib/backend/tauri.ts";

function mcpStatus(overrides: Partial<McpServerStatus> = {}): McpServerStatus {
  return {
    installed: true,
    installation_source: "scoop",
    npm_available: false,
    npm_installed: false,
    node_path: null,
    node_version: null,
    current_version: "0.4.88",
    latest_version: "0.4.89",
    update_available: true,
    bin_path: "/scoop/apps/dbx-mcp/current/dbx-mcp.exe",
    native_bin_path: "/scoop/apps/dbx-mcp/current/dbx-mcp.exe",
    script_path: null,
    data_dir: null,
    install_command: "scoop install dbx-mcp",
    update_command: "scoop update dbx-mcp",
    uninstall_command: "scoop uninstall dbx-mcp",
    error: null,
    ...overrides,
  };
}

test("reports the Scoop command for a Scoop-managed MCP instead of updating in-app", () => {
  assert.equal(mcpUpdateBlockedBySource(mcpStatus()), "scoop update dbx-mcp");
  assert.equal(mcpUpdateBlockedBySource(mcpStatus({ update_command: "scoop update dbx-mcp --global" })), "scoop update dbx-mcp --global");
});

test("leaves self-managed MCP installations updatable", () => {
  for (const installation_source of ["native", "homebrew", "npm", null] as const) {
    assert.equal(mcpUpdateBlockedBySource(mcpStatus({ installation_source })), null);
  }
  assert.equal(mcpUpdateBlockedBySource(null), null);
});
