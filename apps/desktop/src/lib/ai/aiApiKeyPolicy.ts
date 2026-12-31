import aiApiKeyPolicyJson from "../../../../../crates/dbx-ai-provider/assets/ai-api-key-policy.json";

export interface AiApiKeyPolicy {
  defaultUnknownProviderRequiresApiKey: boolean;
  cliProviders: readonly string[];
  customEndpointProviders: readonly string[];
  officialProviderHosts: Readonly<Record<string, readonly string[]>>;
  partnerPresetHosts: readonly string[];
}

export const AI_API_KEY_POLICY: AiApiKeyPolicy = aiApiKeyPolicyJson;

function normalizePolicyHost(raw: string | null | undefined): string | null {
  const normalized = (raw ?? "").trim().replace(/\.+$/, "").toLowerCase();
  return normalized || null;
}

export function extractAiEndpointHost(endpoint: string | null | undefined): string | null {
  const trimmed = (endpoint ?? "").trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return normalizePolicyHost(url.hostname);
  } catch {
    return null;
  }
}

function containsNormalizedHost(hosts: readonly string[], candidate: string): boolean {
  return hosts.some((entry) => normalizePolicyHost(entry) === candidate);
}

/**
 * Evaluates whether a `(provider, endpoint)` configuration requires an API key
 * against the shared policy in `crates/dbx-ai-provider/assets/ai-api-key-policy.json`.
 * Mirrors `AiApiKeyPolicy::requires_api_key` in `crates/dbx-ai-provider/src/ai.rs`.
 */
export function evaluateAiApiKeyPolicy(policy: AiApiKeyPolicy, provider: string | null | undefined, endpoint: string | null | undefined = ""): boolean {
  const normalizedProvider = (provider ?? "").trim().toLowerCase();
  if (policy.cliProviders.some((entry) => entry.toLowerCase() === normalizedProvider)) {
    return false;
  }
  const host = extractAiEndpointHost(endpoint);
  if (policy.customEndpointProviders.some((entry) => entry.toLowerCase() === normalizedProvider)) {
    return host !== null && containsNormalizedHost(policy.partnerPresetHosts, host);
  }
  const officialEntry = Object.entries(policy.officialProviderHosts).find(([key]) => key.toLowerCase() === normalizedProvider);
  if (officialEntry) {
    const officialHosts = officialEntry[1];
    const hasValidOfficialHost = officialHosts.some((entry) => normalizePolicyHost(entry) !== null);
    if (!hasValidOfficialHost) {
      return policy.defaultUnknownProviderRequiresApiKey;
    }
    if (host === null) return true;
    return containsNormalizedHost(officialHosts, host) || containsNormalizedHost(policy.partnerPresetHosts, host);
  }
  return policy.defaultUnknownProviderRequiresApiKey;
}

export function aiConfigRequiresApiKey(provider: string | null | undefined, endpoint: string | null | undefined = ""): boolean {
  return evaluateAiApiKeyPolicy(AI_API_KEY_POLICY, provider, endpoint);
}
