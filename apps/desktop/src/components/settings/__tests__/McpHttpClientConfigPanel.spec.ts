// @vitest-environment happy-dom

import { createApp, h, nextTick, reactive } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import McpHttpClientConfigPanel from "../McpHttpClientConfigPanel.vue";
import { buildMcpHttpAntigravityConfig, MCP_HTTP_CLIENT_TABS, type McpHttpClientTab } from "@/lib/mcp/mcpConfigTemplates";

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

const cleanup: Array<() => void> = [];
afterEach(() => cleanup.splice(0).forEach((unmount) => unmount()));

function mountPanel(initial: { tab?: McpHttpClientTab; endpoint?: string; accessToken?: string; copiedTab?: McpHttpClientTab | "" } = {}) {
  const props = reactive({
    tab: initial.tab ?? ("claude" as McpHttpClientTab),
    endpoint: initial.endpoint ?? "http://127.0.0.1:5225/mcp",
    accessToken: initial.accessToken ?? "tok-demo-123",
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
  it("renders all Streamable HTTP client tabs and starts expanded by default", () => {
    const { root } = mountPanel();
    const details = root.querySelector<HTMLDetailsElement>("[data-mcp-http-client-config]")!;
    expect(details.open).toBe(true);
    const tabs = Array.from(root.querySelectorAll('[role="tab"]'));
    expect(tabs).toHaveLength(MCP_HTTP_CLIENT_TABS.length);
    expect(tabs.map((tab) => tab.textContent?.trim())).toContain("Antigravity");
  });

  it("renders Antigravity Streamable HTTP config and emits copy payload", async () => {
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

    const copyButton = root.querySelector<HTMLButtonElement>('button[title="common.copy"]')!;
    copyButton.click();
    await nextTick();
    expect(onCopy).toHaveBeenCalledExactlyOnceWith({
      tab: "antigravity",
      text: code,
    });
  });
});
