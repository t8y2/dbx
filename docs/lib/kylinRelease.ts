const releases = "https://github.com/t8y2/dbx/releases/download";
export const debArchitectures = ["amd64", "arm64"] as const;
type DebArch = (typeof debArchitectures)[number];
export type KylinVersions = Partial<Record<DebArch, string>>;

// The desktop updater verifies signatures during installation. The website uses
// only a numeric version from the official channel, never a URL from a feed.
export function kylinDownload(arch: DebArch, version?: string) {
  if (!version || typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[1-9]\d*)?$/.test(version)) return null;
  return `${releases}/kylin-v${version}/dbx-kylin_${version}_${arch}.deb`;
}

export async function kylinVersions(): Promise<KylinVersions> {
  const versions: KylinVersions = {};
  await Promise.all(debArchitectures.map(async (arch) => {
    try {
      const res = await fetch(`${releases}/kylin-stable/latest-${arch}.json`, { signal: AbortSignal.timeout(6000) });
      if (!res.ok) return;
      const envelope = await res.json() as { manifest: string };
      const data = JSON.parse(envelope.manifest);
      if (data.format === "dbx-kylin-v1" && data.package === "dbx-kylin" && data.arch === arch && kylinDownload(arch, data.version)) {
        versions[arch] = data.version;
      }
    } catch {
      // Each architecture may be unavailable during first publication.
    }
  }));
  return versions;
}
