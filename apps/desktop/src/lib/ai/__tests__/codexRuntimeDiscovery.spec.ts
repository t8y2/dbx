import { describe, expect, it } from "vitest";
import { codexRuntimeSourceLabelKey, isCodexRuntimeSelected, isValidWslCodexPath, isWslCodexPath, normalizeDiscoveredCodexRuntimes } from "@/lib/ai/codexRuntimeDiscovery";
import type { DiscoveredCodexRuntime } from "@/types/ai";

describe("codexRuntimeDiscovery", () => {
  it("recognizes and validates wsl:// targets consistently with Rust rules", () => {
    expect(isWslCodexPath("wsl://Ubuntu/usr/local/bin/codex")).toBe(true);
    expect(isWslCodexPath("WSL://Ubuntu-24.04/codex")).toBe(true);
    expect(isWslCodexPath(String.raw`C:\Tools\codex.exe`)).toBe(false);

    expect(isValidWslCodexPath("wsl://Ubuntu/usr/local/bin/codex")).toBe(true);
    expect(isValidWslCodexPath("wsl://Ubuntu-24.04/home/alice/.nvm/versions/node/v22.14.0/bin/codex")).toBe(true);
    expect(isValidWslCodexPath("wsl://Ubuntu/codex")).toBe(true);
    expect(isValidWslCodexPath("wsl://Ubuntu")).toBe(true);

    for (const bad of ["wsl://", "wsl:///usr/bin/codex", "wsl://-d/codex", "wsl://Ubuntu;id/codex", "wsl://Ubuntu/-x", "wsl://Ubuntu/FOO=bar", String.raw`wsl://Ubuntu/C:\codex.exe`, "wsl://Ubuntu/codex\nid"]) {
      expect(isValidWslCodexPath(bad), bad).toBe(false);
    }
  });

  it("matches selected runtimes case-insensitively on Windows paths and case-sensitively on WSL targets", () => {
    const desktop: DiscoveredCodexRuntime = {
      path: String.raw`C:\Users\Alice\AppData\Local\OpenAI\Codex\bin\a1b2\codex.exe`,
      source: "desktop-app",
      label: "ChatGPT / Codex Desktop",
      recommended: true,
    };
    const wsl: DiscoveredCodexRuntime = {
      path: "wsl://Ubuntu/usr/local/bin/codex",
      source: "wsl",
      label: "WSL2 (Ubuntu)",
      distro: "Ubuntu",
      isDefaultDistro: true,
    };

    expect(isCodexRuntimeSelected("c:/users/alice/appdata/local/openai/codex/bin/a1b2/codex.exe", desktop)).toBe(true);
    expect(isCodexRuntimeSelected("", desktop)).toBe(false);
    expect(isCodexRuntimeSelected("wsl://Ubuntu/usr/local/bin/codex", wsl)).toBe(true);
    expect(isCodexRuntimeSelected("wsl://Ubuntu/USR/LOCAL/BIN/CODEX", wsl)).toBe(false);
  });

  it("deduplicates discovered runtimes and maps source badge keys", () => {
    const normalized = normalizeDiscoveredCodexRuntimes([
      {
        path: String.raw`C:\Users\Alice\AppData\Local\OpenAI\Codex\bin\codex.exe`,
        source: "desktop-app",
        label: "ChatGPT / Codex Desktop",
        recommended: true,
      },
      {
        path: "c:/users/alice/appdata/local/openai/codex/bin/codex.exe",
        source: "desktop-app",
        label: "ChatGPT / Codex Desktop",
      },
      {
        path: "wsl://Ubuntu/home/alice/.local/bin/codex",
        source: "wsl",
        label: "WSL2 (Ubuntu)",
        distro: "Ubuntu",
        isDefaultDistro: true,
      },
    ]);

    expect(normalized).toHaveLength(2);
    expect(normalized[0]?.recommended).toBe(true);
    expect(codexRuntimeSourceLabelKey("desktop-app")).toBe("ai.codexRuntimeSourceDesktopApp");
    expect(codexRuntimeSourceLabelKey("native-cli")).toBe("ai.codexRuntimeSourceNativeCli");
    expect(codexRuntimeSourceLabelKey("wsl")).toBe("ai.codexRuntimeSourceWsl");
  });
});
