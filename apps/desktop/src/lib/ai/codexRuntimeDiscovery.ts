import type { CodexRuntimeSource, DiscoveredCodexRuntime } from "@/types/ai";

const WSL_URI_PREFIX = "wsl://";
const WSL_DISTRO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isWslCodexPath(value: string): boolean {
  return value.trim().toLowerCase().startsWith(WSL_URI_PREFIX);
}

/**
 * Mirrors Rust `parse_wsl_codex_target` validation so malformed `wsl://` inputs
 * surface inline before saving or testing a Codex CLI profile.
 */
export function isValidWslCodexPath(value: string): boolean {
  const trimmed = value.trim();
  if (!isWslCodexPath(trimmed)) return false;
  const rest = trimmed.slice(WSL_URI_PREFIX.length);
  const slashIndex = rest.indexOf("/");
  const distro = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
  const tail = slashIndex === -1 ? "" : rest.slice(slashIndex + 1);

  if (!distro || distro === "." || distro === ".." || !WSL_DISTRO_RE.test(distro)) {
    return false;
  }

  const program = !tail ? "codex" : tail.startsWith("/") ? tail : tail.includes("/") ? `/${tail}` : tail;
  if (!program || program.length > 1024) return false;
  if (program.startsWith("-") || program.includes("=") || program.includes("\\")) return false;
  for (let i = 0; i < program.length; i++) {
    const code = program.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function normalizedCodexPathKey(path: string): string {
  const trimmed = path.trim();
  if (isWslCodexPath(trimmed)) return trimmed;
  if (trimmed.includes("\\") || /^[A-Za-z]:/.test(trimmed)) {
    return trimmed.replace(/\//g, "\\").toLowerCase();
  }
  return trimmed;
}

export function isCodexRuntimeSelected(currentPath: string, runtime: DiscoveredCodexRuntime): boolean {
  const trimmed = currentPath.trim();
  if (!trimmed) return false;
  return normalizedCodexPathKey(trimmed) === normalizedCodexPathKey(runtime.path);
}

export function normalizeDiscoveredCodexRuntimes(runtimes: DiscoveredCodexRuntime[]): DiscoveredCodexRuntime[] {
  const seen = new Set<string>();
  const normalized: DiscoveredCodexRuntime[] = [];
  for (const runtime of runtimes) {
    const path = runtime.path?.trim();
    if (!path) continue;
    const key = normalizedCodexPathKey(path);
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push({
      ...runtime,
      path,
      recommended: runtime.recommended ?? normalized.length === 0,
    });
  }
  return normalized;
}

export function codexRuntimeSourceLabelKey(source: CodexRuntimeSource): string {
  switch (source) {
    case "desktop-app":
      return "ai.codexRuntimeSourceDesktopApp";
    case "wsl":
      return "ai.codexRuntimeSourceWsl";
    default:
      return "ai.codexRuntimeSourceNativeCli";
  }
}
