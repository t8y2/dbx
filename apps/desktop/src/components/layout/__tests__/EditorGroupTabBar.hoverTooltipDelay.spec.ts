// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, onUnmounted, reactive } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";

interface MountedTooltipRecord {
  hasOpenProp: () => boolean;
  delayDuration: () => number | undefined;
}

const mountedTooltips = new Set<MountedTooltipRecord>();

vi.mock("vue-i18n", async () => {
  const actual = await vi.importActual<typeof import("vue-i18n")>("vue-i18n");
  return { ...actual, useI18n: () => ({ t: (key: string) => key }) };
});

vi.mock("@/components/ui/tooltip", async () => {
  const actual = await vi.importActual<typeof import("@/components/ui/tooltip")>("@/components/ui/tooltip");
  const Tooltip = defineComponent({
    name: "TooltipSpy",
    props: {
      delayDuration: { type: Number, default: undefined },
      open: { type: Boolean, default: undefined },
    },
    setup(props, { attrs, slots }) {
      const record: MountedTooltipRecord = {
        hasOpenProp: () => props.open !== undefined,
        delayDuration: () => props.delayDuration,
      };
      mountedTooltips.add(record);
      onUnmounted(() => {
        mountedTooltips.delete(record);
      });
      return () => h(actual.Tooltip, { ...attrs, delayDuration: props.delayDuration, open: props.open }, slots);
    },
  });
  return { ...actual, Tooltip };
});

import { TooltipProvider } from "@/components/ui/tooltip";
import { TAB_HOVER_TOOLTIP_DEFAULT_DELAY_MS } from "@/lib/sidebar/sidebarHoverSettings";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import EditorGroupTabBar from "../EditorGroupTabBar.vue";

let unmount: (() => void) | undefined;

afterEach(() => {
  unmount?.();
  unmount = undefined;
  mountedTooltips.clear();
  setActivePinia(undefined);
});

it("passes monotonic resolved delayDuration to query and plugin-center tab tooltips", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const queryStore = useQueryStore();
  const settingsStore = useSettingsStore();
  queryStore.createTab("conn-1", "db", "first");

  const specialPageTabs = reactive({
    settingsOpen: false,
    settingsActive: false,
    driverStoreOpen: false,
    driverStoreActive: false,
    pluginCenterOpen: true,
    pluginCenterActive: false,
    driverUpdateCount: 0,
  });

  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    render: () =>
      h(TooltipProvider, { delayDuration: TAB_HOVER_TOOLTIP_DEFAULT_DELAY_MS }, () =>
        h(EditorGroupTabBar, {
          groupId: queryStore.groups[0].id,
          tabs: queryStore.tabs,
          activeTabId: queryStore.activeTabId,
          specialPageTabs,
        }),
      ),
  });
  app.use(pinia);
  app.mount(host);
  unmount = () => {
    app.unmount();
    host.remove();
  };

  const tabTooltipDelays = () => [...mountedTooltips].filter((entry) => entry.hasOpenProp()).map((entry) => entry.delayDuration());

  // Default 0 preserves the 300ms tab tooltip baseline instead of passing undefined or inverting below 1-299ms.
  await nextTick();
  expect(tabTooltipDelays()).toEqual([300, 300]);

  // Values below the baseline stay monotonic at 300ms rather than becoming faster than 0.
  settingsStore.updateEditorSettings({ hoverTooltipDelayMs: 100 });
  await nextTick();
  expect(tabTooltipDelays()).toEqual([300, 300]);

  // Values above the baseline propagate directly to both query tabs and the plugin-center tab.
  settingsStore.updateEditorSettings({ hoverTooltipDelayMs: 1200 });
  await nextTick();
  expect(tabTooltipDelays()).toEqual([1200, 1200]);

  // Resetting back to 0 restores the 300ms baseline.
  settingsStore.updateEditorSettings({ hoverTooltipDelayMs: 0 });
  await nextTick();
  expect(tabTooltipDelays()).toEqual([300, 300]);
});
