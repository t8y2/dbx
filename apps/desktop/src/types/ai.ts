export type AiProvider =
  | "claude"
  | "openai"
  | "gemini"
  | "deepseek"
  | "kimi"
  | "qwen"
  | "zhipu"
  | "minimax"
  | "ollama"
  | "anthropic-compatible"
  | "openai-compatible"
  | "claude-code-cli"
  | "pi-agent-cli"
  | "codex-cli"
  | "opencode-cli"
  | "cursor-cli"
  | "grok-cli"
  | "codebuddy-cli"
  | "qoder-cli"
  | "custom";
export type AiApiStyle = "completions" | "responses" | "anthropic-messages";
export type AiAuthMethod = "api-key" | "bearer";
export type AiEffortLevel = "low" | "medium" | "high" | "xhigh" | "max";
export type AiReasoningLevel = "default" | "minimal" | AiEffortLevel;
export type AiCapabilitySource = "providerApi" | "localCli" | "officialRegistry" | "custom";
export type AiAssistantMode = "ask" | "agent";

export type AiEffortSelection = { kind: "providerDefault" } | { kind: "disabled" } | { kind: "enum"; value: string } | { kind: "integer"; value: number } | { kind: "boolean"; value: boolean } | { kind: "text"; value: string };

export interface AiEffortOption {
  id: string;
  label: string;
  description?: string;
  selection: AiEffortSelection;
}

export type AiEffortCapability =
  | { kind: "enum"; options: AiEffortOption[]; default: AiEffortSelection; source: AiCapabilitySource }
  | { kind: "integer"; min: number; max: number; step: number; default: AiEffortSelection; specialValues?: AiEffortOption[]; source: AiCapabilitySource }
  | { kind: "boolean"; default: AiEffortSelection; source: AiCapabilitySource }
  | { kind: "freeText"; placeholder?: string; source: AiCapabilitySource }
  | { kind: "unsupported" };

export interface AiConfiguredModel {
  name: string;
  label?: string;
  supportedEffortLevels?: AiEffortLevel[];
}

export interface AiConfig {
  provider: AiProvider;
  apiKey: string;
  authMethod: AiAuthMethod;
  endpoint: string;
  model: string;
  models?: AiConfiguredModel[];
  apiStyle: AiApiStyle;
  /** Additional HTTP headers sent to API-based AI providers. */
  customHeaders?: Record<string, string>;
  proxyEnabled?: boolean;
  proxyUrl?: string;
  /** Disable TLS certificate verification for the AI endpoint (self-signed/private CA only). */
  skipTlsVerify?: boolean;
  enableThinking?: boolean;
  reasoningLevel?: AiReasoningLevel;
  /** Optional per-configuration output budget sent as max_tokens/max_output_tokens. */
  maxOutputTokens?: number;
  contextWindow?: number;
  codexCliPath?: string | null;
  codexCliEnv?: Record<string, string>;
  claudeCodeCliPath?: string | null;
  claudeCodeCliEnv?: Record<string, string>;
  piAgentCliPath?: string | null;
  piAgentCliEnv?: Record<string, string>;
  opencodeCliPath?: string | null;
  opencodeCliEnv?: Record<string, string>;
  opencodeCliVersion?: string | null;
  cursorCliPath?: string | null;
  cursorCliEnv?: Record<string, string>;
  grokCliPath?: string | null;
  grokCliEnv?: Record<string, string>;
  codebuddyCliPath?: string | null;
  codebuddyCliEnv?: Record<string, string>;
  qoderCliPath?: string | null;
  qoderCliEnv?: Record<string, string>;
  runtimeEffort?: AiEffortSelection | null;
}

export interface AiTestConnectionResult {
  success: boolean;
  message: string;
  latencyMs?: number;
  modelUsed: string;
  errorCategory?: string;
}

export type CodexRuntimeSource = "native-cli" | "desktop-app" | "wsl";

export interface DiscoveredCodexRuntime {
  path: string;
  source: CodexRuntimeSource;
  label: string;
  distro?: string;
  isDefaultDistro?: boolean;
  recommended?: boolean;
}

export interface AiConfigItem extends AiConfig {
  id: string;
  name: string;
  isDefault?: boolean;
}

export interface CcSwitchImportSkipped {
  appType: string;
  name: string;
  reason: string;
}

export interface CcSwitchImportResult {
  configs: AiConfigItem[];
  skipped: CcSwitchImportSkipped[];
}

export interface AiActiveModelSelection {
  configId: string;
  modelId: string;
}

export interface AiModelEffortPreference {
  configId: string;
  modelId: string;
  selection: AiEffortSelection;
}

export interface AiChatSelectionState {
  version: number;
  active?: AiActiveModelSelection;
  effortPreferences: AiModelEffortPreference[];
  defaultMode?: AiAssistantMode;
  /** Whether new AI conversations start with the action picker on `auto` (#9118). */
  defaultAutoRouting?: boolean;
  /** Whether opening the AI panel restores the most recently updated conversation. */
  restoreLastConversation?: boolean;
  /** Whether to include query result previews in AI context (#12757). Defaults to false to prevent leaking sensitive row data. */
  includeQueryResult?: boolean;
  /** Inverted alias for includeQueryResult (#12757). */
  excludeQueryResult?: boolean;
  /** Prompt template ids auto-applied when the AI panel opens, keyed by connection db_type. */
  defaultTemplatesByDbType?: Record<string, string[]>;
  /** Prompt template ids from the most recent send, keyed by connection db_type. */
  lastUsedTemplatesByDbType?: Record<string, string[]>;
}

export type WebSearchProviderKind = "tavily" | "exa_mcp" | "deepseek" | "searxng";
export type TavilyAuthMode = "keyless" | "api_key";
export type ExaMcpAuthMode = "anonymous" | "api_key";
/** How the composer Globe toggle behaves after a message is sent. */
export type WebSearchToggleMode = "per_message" | "sticky";

export interface TavilyWebSearchConfig {
  authMode: TavilyAuthMode;
  endpoint: string;
  /** Stored encrypted by the backend; never written into app settings JSON. */
  apiKey: string;
}

export interface ExaMcpWebSearchConfig {
  authMode: ExaMcpAuthMode;
  endpoint: string;
  /** Stored encrypted by the backend; never written into app settings JSON. */
  apiKey: string;
}

export interface DeepSeekWebSearchConfig {
  endpoint: string;
  /** Stored encrypted by the backend; never written into app settings JSON. */
  apiKey: string;
}

export interface SearXngWebSearchConfig {
  endpoint: string;
}

export interface WebSearchProvidersConfig {
  tavily: TavilyWebSearchConfig;
  exa_mcp: ExaMcpWebSearchConfig;
  deepseek: DeepSeekWebSearchConfig;
  searxng: SearXngWebSearchConfig;
}

export interface WebSearchLimits {
  maxResults: number;
  maxSearchCalls: number;
  maxFetchCalls: number;
  timeoutSeconds: number;
  maxFetchChars: number;
  maxTotalResultChars: number;
}

export interface WebSearchConfig {
  version: number;
  enabled: boolean;
  activeProvider: WebSearchProviderKind;
  toggleMode: WebSearchToggleMode;
  providers: WebSearchProvidersConfig;
  limits: WebSearchLimits;
}

/** Secret-free availability snapshot returned to the chat panel. */
export interface WebSearchStatus {
  enabled: boolean;
  configured: boolean;
  usable: boolean;
  activeProvider: WebSearchProviderKind;
  toggleMode: WebSearchToggleMode;
}
