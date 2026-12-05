// @vitest-environment happy-dom

import { createApp, h, nextTick, reactive } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import McpHttpClientConfigPanel from "../McpHttpClientConfigPanel.vue";
import { buildMcpHttpAntigravityConfig, buildMcpHttpClaudeConfig, buildMcpHttpVsCodeConfig, MCP_HTTP_CLIENT_TABS, MCP_HTTP_TOKEN_PLACEHOLDER, type McpHttpClientTab } from "@/lib/mcp/mcpConfigTemplates";

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

const cleanup: Array<() => void> = [];
afterEach(() => cleanup.splice(0).forEach((unmount) => unmount()));

function mountPanel(initial: { tab?: McpHttpClientTab; endpoint?: string; accessToken?: string | null; copiedTab?: McpHttpClientTab | "" } = {}) {
  const props = reactive({
    tab: initial.tab ?? ("claude" as McpHttpClientTab),
    endpoint: initial.endpoint ?? "http://127.0.0.1:5225/mcp",
    accessToken: "accessToken" in initial ? initial.accessToken : "tok-demo-123",
    copiedTab: initial.copiedTab ?? ("" as McpHttpClientTab | ""),
  });
  const onCopy = vi.fn();
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp({
    render: () =>
      h(McpHttpClientConfigPanel, {
        ...props,
        "onUpdate:tab": (value: McpHttpClientTab) => {
          props.tab = value;
        },
        onCopy,
      }),
  });
  app.mount(root);
  cleanup.push(() => {
    app.unmount();
    root.remove();
  });
  return { root, props, onCopy };
}

describe("McpHttpClientConfigPanel", () => {
  it("renders all Streamable HTTP client tabs and defaults Claude Code to an env-var reference", () => {
    const { root } = mountPanel();
    const details = root.querySelector<HTMLDetailsElement>("[data-mcp-http-client-config]")!;
    expect(details.open).toBe(true);
    const tabs = Array.from(root.querySelectorAll('[role="tab"]'));
    expect(tabs).toHaveLength(MCP_HTTP_CLIENT_TABS.length);
    expect(tabs.map((tab) => tab.textContent?.trim())).toContain("Antigravity");

    const code = root.querySelector("pre code")?.textContent ?? "";
    expect(code).toBe(buildMcpHttpClaudeConfig({ endpoint: "http://127.0.0.1:5225/mcp" }));
    expect(code).not.toContain("tok-demo-123");
    expect(root.querySelector("[data-mcp-http-env-hint]")).not.toBeNull();
  });

  it("uses VS Code password input references without embedding plaintext tokens", async () => {
    const { root } = mountPanel({ tab: "vscode" });
    await nextTick();

    const code = root.querySelector("pre code")?.textContent ?? "";
    expect(code).toBe(buildMcpHttpVsCodeConfig({ endpoint: "http://127.0.0.1:5225/mcp" }));
    expect(code).not.toContain("tok-demo-123");
    expect(root.querySelector("[data-mcp-http-vscode-hint]")).not.toBeNull();
  });

  it("warns about plaintext credentials for Antigravity when accessToken is present and emits copy payload", async () => {
    const { root, onCopy } = mountPanel({ tab: "antigravity" });
    await nextTick();

    const code = root.querySelector("pre code")?.textContent ?? "";
    expect(code).toBe(
      buildMcpHttpAntigravityConfig({
        endpoint: "http://127.0.0.1:5225/mcp",
        accessToken: "tok-demo-123",
      }),
    );
    expect(root.textContent).toContain("settings.mcpAntigravityConfigPath");
    expect(root.querySelector("[data-mcp-http-plaintext-warning]")).not.toBeNull();

    const copyButton = root.querySelector<HTMLButtonElement>('button[title="common.copy"]')!;
    copyButton.click();
    await nextTick();
    expect(onCopy).toHaveBeenCalledExactlyOnceWith({
      tab: "antigravity",
      text: code,
    });
  });

  it("renders a placeholder token and guidance when deployment-managed HTTP does not expose accessToken", async () => {
    const { root } = mountPanel({
      tab: "antigravity",
      endpoint: "https://dbx.example.com/mcp",
      accessToken: null,
    });
    await nextTick();

    const code = root.querySelector("pre code")?.textContent ?? "";
    expect(code).toContain(MCP_HTTP_TOKEN_PLACEHOLDER);
    expect(root.querySelector("[data-mcp-http-placeholder-hint]")).not.toBeNull();
    expect(root.querySelector("[data-mcp-http-plaintext-warning]")).toBeNull();
  });
});
