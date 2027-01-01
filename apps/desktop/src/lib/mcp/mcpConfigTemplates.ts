export interface McpLaunchConfig {
  command: string;
  args?: readonly string[];
  env?: Readonly<Record<string, string>>;
}

export function mcpProfileEnv(status?: { data_dir?: string | null; local_key_policy?: "platform" | "managed" | null } | null): Record<string, string> | undefined {
  const env: Record<string, string> = {};
  if (status?.data_dir) env.DBX_DATA_DIR = status.data_dir;
  if (status?.local_key_policy) env.DBX_LOCAL_KEY_POLICY = status.local_key_policy;
  return Object.keys(env).length ? env : undefined;
}

const DEFAULT_MCP_LAUNCH_CONFIG: McpLaunchConfig = {
  command: "dbx-mcp-server",
};

export function preferMcpNativeLaunch(config?: McpLaunchConfig, nativeBinPath?: string | null): McpLaunchConfig | undefined {
  return nativeBinPath ? { command: nativeBinPath, env: config?.env } : config;
}

function launchConfig(config?: McpLaunchConfig): McpLaunchConfig {
  return config ?? DEFAULT_MCP_LAUNCH_CONFIG;
}

function withLaunchConfig(dbx: Record<string, unknown>, config?: McpLaunchConfig): Record<string, unknown> {
  const launch = launchConfig(config);
  dbx.command = launch.command;
  if (launch.args && launch.args.length > 0) {
    dbx.args = [...launch.args];
  }
  if (launch.env && Object.keys(launch.env).length > 0) {
    dbx.env = { ...launch.env };
  }
  return dbx;
}

function quotedStringArray(values: readonly string[]): string {
  return `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;
}

export function mcpWebBackendUrl(origin: string, apiPath: string): string {
  return new URL(apiPath, origin).toString().replace(/\/api\/?$/, "");
}

export function buildMcpJsonConfig(config?: McpLaunchConfig): string {
  const dbx: Record<string, unknown> = {
    ...withLaunchConfig({}, config),
  };

  return JSON.stringify({ mcpServers: { dbx } }, null, 2);
}

export function buildMcpTraeConfig(config?: McpLaunchConfig, nativeBinPath?: string): string {
  return buildMcpJsonConfig(preferMcpNativeLaunch(config, nativeBinPath));
}

export function buildMcpQoderConfig(config?: McpLaunchConfig, nativeBinPath?: string): string {
  return buildMcpTraeConfig(config, nativeBinPath);
}

export function buildMcpVsCodeConfig(config?: McpLaunchConfig): string {
  const dbx: Record<string, unknown> = {
    type: "stdio",
    ...withLaunchConfig({}, config),
  };

  return JSON.stringify({ servers: { dbx } }, null, 2);
}

export function buildMcpCherryStudioConfig(config?: McpLaunchConfig): string {
  const launch = launchConfig(config);
  const dbx: Record<string, unknown> = {
    name: "dbx",
    description: "",
    baseUrl: "",
    command: launch.command,
    args: [...(launch.args ?? [])],
    env: { ...launch.env },
    isActive: true,
    type: "stdio",
  };

  return JSON.stringify({ mcpServers: { dbx } }, null, 2);
}

export function buildMcpCodexConfig(config?: McpLaunchConfig): string {
  const launch = launchConfig(config);
  const lines = ["[mcp_servers.dbx]", `command = ${JSON.stringify(launch.command)}`];

  if (launch.args && launch.args.length > 0) {
    lines.push(`args = ${quotedStringArray(launch.args)}`);
  }
  if (launch.env && Object.keys(launch.env).length > 0) {
    lines.push("", "[mcp_servers.dbx.env]");
    for (const [key, value] of Object.entries(launch.env)) {
      lines.push(`${key} = ${JSON.stringify(value)}`);
    }
  }

  return lines.join("\n");
}

export function buildMcpDeepSeekHarnessConfig(config?: McpLaunchConfig): string {
  const launch = launchConfig(config);
  const lines = ["- insert:", "    - id: mcp-dbx", "      name: '@deepseek-ai/dsh-mcp-client'", "      config:", "        serverName: dbx", "        transport: stdio", `        command: ${JSON.stringify(launch.command)}`];

  if (launch.args && launch.args.length > 0) {
    lines.push(`        args: ${quotedStringArray(launch.args)}`);
  }
  if (launch.env && Object.keys(launch.env).length > 0) {
    lines.push("        env:");
    for (const [key, value] of Object.entries(launch.env)) {
      lines.push(`          ${JSON.stringify(key)}: ${JSON.stringify(value)}`);
    }
  }

  return lines.join("\n");
}

export function buildMcpOpenCodeConfig(config?: McpLaunchConfig): string {
  const launch = launchConfig(config);
  const dbx: Record<string, unknown> = {
    type: "local",
    command: [launch.command, ...(launch.args ?? [])],
  };
  if (launch.env && Object.keys(launch.env).length > 0) {
    dbx.environment = { ...launch.env };
  }

  return JSON.stringify({ mcp: { dbx } }, null, 2);
}

export type McpStdioClientTab = "claude" | "cursor" | "codebuddy" | "zcode" | "trae" | "vscode" | "windsurf" | "codex" | "deepseek-harness" | "opencode" | "pi" | "cherry-studio" | "qoder" | "workbuddy" | "antigravity" | "atomcode";

export interface McpStdioClientTabOption {
  value: McpStdioClientTab;
  label: string;
  hintKey?: string;
  buildConfig: (config?: McpLaunchConfig) => string;
}

/** To support another client, add a row; one that reads the standard `mcpServers` JSON uses `buildMcpJsonConfig`. */
export const MCP_STDIO_CLIENT_TABS: readonly McpStdioClientTabOption[] = [
  { value: "claude", label: "Claude Code", buildConfig: buildMcpJsonConfig },
  { value: "cursor", label: "Cursor", hintKey: "settings.mcpCursorConfigPath", buildConfig: buildMcpJsonConfig },
  { value: "codebuddy", label: "CodeBuddy Code CLI", hintKey: "settings.mcpCodeBuddyConfigPath", buildConfig: buildMcpJsonConfig },
  { value: "zcode", label: "ZCode", hintKey: "settings.mcpZCodeConfigPath", buildConfig: buildMcpJsonConfig },
  { value: "trae", label: "TRAE", hintKey: "settings.mcpTraeConfigPath", buildConfig: (config) => buildMcpTraeConfig(config) },
  { value: "vscode", label: "VS Code", hintKey: "settings.mcpVsCodeConfigPath", buildConfig: buildMcpVsCodeConfig },
  { value: "windsurf", label: "Windsurf", hintKey: "settings.mcpWindsurfConfigPath", buildConfig: buildMcpJsonConfig },
  { value: "codex", label: "Codex", hintKey: "settings.mcpCodexConfigPath", buildConfig: buildMcpCodexConfig },
  { value: "deepseek-harness", label: "DeepSeek Harness", hintKey: "settings.mcpDeepSeekHarnessConfigPath", buildConfig: buildMcpDeepSeekHarnessConfig },
  { value: "opencode", label: "OpenCode", hintKey: "settings.mcpOpenCodeConfigPath", buildConfig: buildMcpOpenCodeConfig },
  { value: "pi", label: "Pi", hintKey: "settings.mcpPiConfigPath", buildConfig: buildMcpJsonConfig },
  { value: "cherry-studio", label: "Cherry Studio", hintKey: "settings.mcpCherryStudioConfigPath", buildConfig: buildMcpCherryStudioConfig },
  { value: "qoder", label: "Qoder", hintKey: "settings.mcpQoderConfigPath", buildConfig: (config) => buildMcpQoderConfig(config) },
  { value: "workbuddy", label: "WorkBuddy", hintKey: "settings.mcpWorkBuddyConfigPath", buildConfig: buildMcpJsonConfig },
  { value: "antigravity", label: "Antigravity", hintKey: "settings.mcpAntigravityConfigPath", buildConfig: buildMcpJsonConfig },
  { value: "atomcode", label: "AtomCode", hintKey: "settings.mcpAtomCodeConfigPath", buildConfig: buildMcpJsonConfig },
];

export const MCP_HTTP_TOKEN_ENV_VAR = "DBX_MCP_TOKEN";
export const MCP_HTTP_TOKEN_PLACEHOLDER = "<YOUR_DBX_MCP_TOKEN>";
export const MCP_HTTP_VSCODE_TOKEN_INPUT_ID = "dbx-mcp-token";

export interface McpHttpConfig {
  endpoint: string;
  accessToken?: string | null;
}

export type McpHttpClientTab = "claude" | "cursor" | "vscode" | "windsurf" | "opencode" | "antigravity" | "generic";
export type McpHttpTokenMode = "env" | "vscode-input" | "plaintext";

export interface McpHttpClientTabOption {
  value: McpHttpClientTab;
  label?: string;
  labelKey?: string;
  hintKey: string;
  tokenMode: McpHttpTokenMode;
}

export const MCP_HTTP_CLIENT_TABS: readonly McpHttpClientTabOption[] = [
  { value: "claude", label: "Claude Code", hintKey: "settings.mcpHttpClaudeConfigPath", tokenMode: "env" },
  { value: "cursor", label: "Cursor", hintKey: "settings.mcpCursorConfigPath", tokenMode: "env" },
  { value: "vscode", label: "VS Code", hintKey: "settings.mcpVsCodeConfigPath", tokenMode: "vscode-input" },
  { value: "windsurf", label: "Windsurf", hintKey: "settings.mcpWindsurfConfigPath", tokenMode: "env" },
  { value: "opencode", label: "OpenCode", hintKey: "settings.mcpOpenCodeConfigPath", tokenMode: "env" },
  { value: "antigravity", label: "Antigravity", hintKey: "settings.mcpAntigravityConfigPath", tokenMode: "plaintext" },
  { value: "generic", labelKey: "settings.mcpHttpClientTabGeneric", hintKey: "settings.mcpHttpClientConfigHint", tokenMode: "plaintext" },
] as const;

function resolvedHttpBearerToken(accessToken?: string | null): string {
  const trimmed = accessToken?.trim();
  return trimmed ? trimmed : MCP_HTTP_TOKEN_PLACEHOLDER;
}

function httpAuthHeaders(bearerValue: string): Record<string, string> {
  return {
    Authorization: `Bearer ${bearerValue}`,
  };
}

export function buildMcpHttpGenericConfig(config: McpHttpConfig): string {
  return JSON.stringify(
    {
      type: "http",
      url: config.endpoint,
      headers: httpAuthHeaders(resolvedHttpBearerToken(config.accessToken)),
    },
    null,
    2,
  );
}

export function buildMcpHttpClaudeConfig(config: McpHttpConfig): string {
  return JSON.stringify(
    {
      mcpServers: {
        dbx: {
          type: "http",
          url: config.endpoint,
          headers: httpAuthHeaders(`\${${MCP_HTTP_TOKEN_ENV_VAR}}`),
        },
      },
    },
    null,
    2,
  );
}

export function buildMcpHttpCursorConfig(config: McpHttpConfig): string {
  return JSON.stringify(
    {
      mcpServers: {
        dbx: {
          url: config.endpoint,
          headers: httpAuthHeaders(`\${env:${MCP_HTTP_TOKEN_ENV_VAR}}`),
        },
      },
    },
    null,
    2,
  );
}

export function buildMcpHttpVsCodeConfig(config: McpHttpConfig): string {
  return JSON.stringify(
    {
      inputs: [
        {
          type: "promptString",
          id: MCP_HTTP_VSCODE_TOKEN_INPUT_ID,
          description: "DBX MCP Bearer Token",
          password: true,
        },
      ],
      servers: {
        dbx: {
          type: "http",
          url: config.endpoint,
          headers: httpAuthHeaders(`\${input:${MCP_HTTP_VSCODE_TOKEN_INPUT_ID}}`),
        },
      },
    },
    null,
    2,
  );
}

export function buildMcpHttpAntigravityConfig(config: McpHttpConfig): string {
  return JSON.stringify(
    {
      mcpServers: {
        dbx: {
          serverUrl: config.endpoint,
          headers: httpAuthHeaders(resolvedHttpBearerToken(config.accessToken)),
        },
      },
    },
    null,
    2,
  );
}

export function buildMcpHttpWindsurfConfig(config: McpHttpConfig): string {
  return JSON.stringify(
    {
      mcpServers: {
        dbx: {
          serverUrl: config.endpoint,
          headers: httpAuthHeaders(`\${env:${MCP_HTTP_TOKEN_ENV_VAR}}`),
        },
      },
    },
    null,
    2,
  );
}

export function buildMcpHttpOpenCodeConfig(config: McpHttpConfig): string {
  return JSON.stringify(
    {
      mcp: {
        dbx: {
          type: "remote",
          url: config.endpoint,
          headers: httpAuthHeaders(`{env:${MCP_HTTP_TOKEN_ENV_VAR}}`),
        },
      },
    },
    null,
    2,
  );
}

export function buildMcpHttpClientConfig(client: McpHttpClientTab, config: McpHttpConfig): string {
  switch (client) {
    case "claude":
      return buildMcpHttpClaudeConfig(config);
    case "cursor":
      return buildMcpHttpCursorConfig(config);
    case "vscode":
      return buildMcpHttpVsCodeConfig(config);
    case "windsurf":
      return buildMcpHttpWindsurfConfig(config);
    case "opencode":
      return buildMcpHttpOpenCodeConfig(config);
    case "antigravity":
      return buildMcpHttpAntigravityConfig(config);
    case "generic":
      return buildMcpHttpGenericConfig(config);
  }
}
