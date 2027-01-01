// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick } from "vue";
import { expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { sidebarTreeRuntimeKey } from "@/lib/sidebar/sidebarTreeRuntime";
import { useConnectionStore } from "@/stores/connectionStore";
import type { ConnectionConfig, TreeNode } from "@/types/database";
import TreeItem from "../TreeItem.vue";

const mocks = vi.hoisted(() => ({
  tooltips: [] as Array<Record<string, unknown>>,
  runtime: {
    requestPaste: vi.fn(),
    openPrimaryVisibleFilter: vi.fn(),
    toggleNode: vi.fn(),
    openDataInNewTab: vi.fn(),
    handleRowClick: vi.fn(),
    handleRowDoubleClick: vi.fn(),
    handleRowKeydown: vi.fn(),
  },
}));

vi.mock("@/components/ui/LightTooltip.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    default: defineComponent({
      name: "LightTooltipStub",
      props: { text: String, disabled: [Boolean, Function], side: String, sideOffset: Number, delay: Number, focusDelay: Number, closeDelay: Number, surface: String },
      setup(props, { slots }) {
        mocks.tooltips.push({ ...props });
        return () => h("span", slots.default?.());
      },
    }),
  };
});

const connection: ConnectionConfig = {
  id: "shop",
  name: "Shop",
  db_type: "sqlite",
  host: "/tmp/shop.sqlite",
  port: 0,
  username: "",
  password: "",
};

function mountTreeItem(node: TreeNode) {
  mocks.tooltips.length = 0;
  const pinia = createPinia();
  useConnectionStore(pinia).connections = [connection];
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp({ render: () => h(TreeItem, { node, depth: 0 }) });
  app.use(pinia).use(i18n);
  app.provide(sidebarTreeRuntimeKey, mocks.runtime as never);
  app.mount(root);
  return {
    cleanup() {
      app.unmount();
      root.remove();
    },
  };
}

function renderedTooltip() {
  const tooltip = mocks.tooltips.find((item) => item.text === "Shop" || item.text === "orders");
  expect(tooltip).toBeDefined();
  return tooltip!;
}

it("delays the detail tooltip on hover but keeps keyboard focus immediate", async () => {
  const mounted = mountTreeItem({ id: "shop", type: "connection", label: "Shop", connectionId: "shop" });
  try {
    await nextTick();
    const tooltip = renderedTooltip();
    expect(tooltip.surface).toBe("popover");
    expect(tooltip.delay).toBe(3000);
    expect(tooltip.focusDelay).toBe(0);
  } finally {
    mounted.cleanup();
  }
});

it("keeps the overflow-label tooltip immediate when a row has no detail rows", async () => {
  const mounted = mountTreeItem({ id: "shop:main:orders", type: "table", label: "orders", connectionId: "shop", database: "main", schema: "main" });
  try {
    await nextTick();
    const tooltip = renderedTooltip();
    expect(tooltip.surface).toBe("foreground");
    expect(tooltip.delay).toBe(0);
    expect(tooltip.focusDelay).toBe(0);
  } finally {
    mounted.cleanup();
  }
});
