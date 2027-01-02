// @vitest-environment happy-dom
import { createApp, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, expect, it, vi } from "vitest";
import en from "@/i18n/locales/en";
import type { ConnectionConfig } from "@/types/database";
import type { McpAccessPolicy } from "@/types/mcpCatalog";
import McpAccessTree from "./McpAccessTree.vue";

let unmount: (() => void) | undefined;
afterEach(() => unmount?.());

function mq(id: string, systemKind: string): ConnectionConfig {
  return { id, name: id, db_type: "mq", host: "127.0.0.1", port: 5672, username: "u", password: "", external_config: { systemKind } } as ConnectionConfig;
}

it("edits queue scopes for RabbitMQ and keeps other message queues unscoped", async () => {
  const accessPolicy = { rules: [] } as unknown as McpAccessPolicy;
  const savePluginScope = vi.fn().mockResolvedValue(accessPolicy);
  const root = document.createElement("div");
  const app = createApp(McpAccessTree, {
    policy: { readOnly: true, allowDangerousSql: false, allowedConnectionIds: null, allowedGroupIds: [], connectionPolicies: [], groupPolicies: [] },
    layout: { groups: [], order: [] },
    connections: [mq("rabbit", "rabbitmq"), mq("kafka", "kafka")],
    accessPolicy,
    savePluginScope,
  });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(root);
  unmount = () => app.unmount();

  expect(root.querySelector('[data-mcp-plugin-scope="kafka"]')).toBeNull();
  expect(root.querySelector('[data-mcp-access-database-scope="rabbit"]')).toBeNull();
  const editor = root.querySelector('[data-mcp-plugin-scope="rabbit"]')!;
  expect(editor.textContent).toContain("Queue");

  const input = editor.querySelector("input")!;
  // Whitespace is part of a RabbitMQ queue name.
  input.value = "orders ";
  input.dispatchEvent(new Event("input"));
  await nextTick();
  editor.querySelector<HTMLButtonElement>('[data-mcp-plugin-scope-add="rabbit"]')!.click();
  expect(savePluginScope).toHaveBeenCalledWith("rabbit", "queue", "orders ", { visible: true }, "selected");
});
