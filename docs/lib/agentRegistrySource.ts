import { buildAgentDownloadCatalogFromRegistry, type AgentDownloadCatalog, type AgentRegistry } from "./agentRegistry";

const AGENT_REGISTRY_URLS = ["https://dl.dbxio.com/agents/agent-registry.json", "https://cnb.cool/dbxio.com/dbx/-/releases/download/agents-latest/agent-registry.json"] as const;

function hasDownloadAssets(catalog: AgentDownloadCatalog): boolean {
  return catalog.bundles.length > 0 || catalog.drivers.length > 0 || catalog.jres.length > 0 || catalog.nativeAgents.length > 0;
}

async function fetchRegistry(url: string): Promise<{ registry: AgentRegistry; updatedAt?: string }> {
  const response = await fetch(url, {
    cache: "force-cache",
    headers: { Accept: "application/json" },
  });
  if (!response.ok) throw new Error(`Download catalog request failed with ${response.status}`);
  const modified = Date.parse(response.headers.get("last-modified") ?? "");
  return { registry: (await response.json()) as AgentRegistry, updatedAt: Number.isFinite(modified) ? new Date(modified).toISOString() : undefined };
}

export async function fetchAgentDownloadCatalog(): Promise<AgentDownloadCatalog | null> {
  const result = await fetchAgentDownloadCatalogWithRegistry();
  return result?.catalog ?? null;
}

export async function fetchAgentDownloadCatalogWithRegistry(): Promise<{ catalog: AgentDownloadCatalog; registry: AgentRegistry } | null> {
  for (const url of AGENT_REGISTRY_URLS) {
    try {
      const { registry, updatedAt } = await fetchRegistry(url);
      const catalog = buildAgentDownloadCatalogFromRegistry(registry);
      if (updatedAt) catalog.registryUpdatedAt = updatedAt;
      if (hasDownloadAssets(catalog)) return { catalog, registry };
    } catch {
      // Both sources contain the same generated registry; try the synchronized mirror next.
    }
  }

  return null;
}
