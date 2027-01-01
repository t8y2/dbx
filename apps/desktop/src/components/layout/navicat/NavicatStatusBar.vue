<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { Database, Layers, LayoutPanelLeft, Moon, Server, Sun } from "@lucide/vue";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { formatNavicatStatusEndpoint, resolveNavicatText, type NavicatStatusBarEmits, type NavicatStatusBarProps } from "./navicatToolbarContract";

const props = defineProps<NavicatStatusBarProps>();
const emit = defineEmits<NavicatStatusBarEmits>();

const { t, te } = useI18n();
const connectionStore = useConnectionStore();
const queryStore = useQueryStore();

function labelFor(primaryKey: string, fallbackText: string, secondaryKey?: string, params?: Record<string, unknown>): string {
  return resolveNavicatText(t, te, primaryKey, fallbackText, params, secondaryKey);
}

const activeTab = computed(() => queryStore.tabs.find((item) => item.id === queryStore.activeTabId));

const activeConnectionId = computed(() => activeTab.value?.connectionId || connectionStore.activeConnectionId || null);

const activeConnection = computed(() => (activeConnectionId.value ? connectionStore.getConfig(activeConnectionId.value) : undefined));

const isConnected = computed(() => Boolean(activeConnectionId.value && connectionStore.connectedIds.has(activeConnectionId.value)));

const statusText = computed(() => (isConnected.value ? labelFor("navicat.connected", "Connected") : labelFor("navicat.disconnected", "Disconnected")));

const connectionName = computed(() => activeConnection.value?.name?.trim() || labelFor("navicat.noConnection", "—"));

const connectionEndpoint = computed(() => {
  const connection = activeConnection.value;
  if (!connection) return "—";
  return formatNavicatStatusEndpoint(connection.host, connection.port);
});

const activeDatabaseSchema = computed(() => {
  const db = activeTab.value?.database?.trim() || activeConnection.value?.database?.trim() || "";
  const schema = activeTab.value?.schema?.trim() || activeConnection.value?.default_schema?.trim() || "";
  if (db && schema && schema !== db) return `${db} / ${schema}`;
  return db || schema || "—";
});

const openTabsCount = computed(() => queryStore.tabs.length);

const tabsCountText = computed(() => labelFor("navicat.tabsCount", "{count} tabs", undefined, { count: openTabsCount.value }));

const toggleThemeLabel = computed(() => labelFor("navicat.toggleTheme", "Toggle Light / Dark Theme", "toolbar.theme"));
const restoreDbxLabel = computed(() => labelFor("navicat.restoreDbx", "DBX Native"));
const restoreDbxTooltip = computed(() => labelFor("navicat.switchToDbxShell", "Switch to DBX Native Shell"));

function toggleLightDarkTheme() {
  emit("set-theme-mode", props.isDark ? "light" : "dark");
}
</script>

<template>
  <footer data-navicat-statusbar role="status" class="navicat-statusbar flex h-6 shrink-0 items-center justify-between gap-3 overflow-hidden px-2 text-[11px] leading-none select-none">
    <!-- Left status fields -->
    <div class="flex min-w-0 items-center gap-3 overflow-hidden">
      <!-- Connection liveness dot + status label -->
      <span class="inline-flex shrink-0 items-center gap-1.5" data-navicat-status-state>
        <span class="h-2 w-2 shrink-0 rounded-full" :class="isConnected ? 'bg-[#006746] dark:bg-[#76DCAC]' : 'bg-muted-foreground/45'" aria-hidden="true" />
        <span class="font-medium text-[var(--navicat-fg,var(--foreground))]">{{ statusText }}</span>
      </span>

      <span class="h-3 w-px shrink-0 bg-[var(--navicat-border,var(--border))]" aria-hidden="true" />

      <!-- Active connection name -->
      <Tooltip>
        <TooltipTrigger as-child>
          <span data-navicat-status-connection class="inline-flex min-w-0 max-w-[180px] items-center gap-1 truncate">
            <Database class="h-3 w-3 shrink-0 opacity-75" aria-hidden="true" />
            <span class="truncate">{{ connectionName }}</span>
          </span>
        </TooltipTrigger>
        <TooltipContent>{{ connectionName }}</TooltipContent>
      </Tooltip>

      <!-- Endpoint host:port -->
      <Tooltip>
        <TooltipTrigger as-child>
          <span data-navicat-status-endpoint class="hidden min-w-0 max-w-[180px] items-center gap-1 truncate font-mono sm:inline-flex">
            <Server class="h-3 w-3 shrink-0 opacity-75" aria-hidden="true" />
            <span class="truncate">{{ connectionEndpoint }}</span>
          </span>
        </TooltipTrigger>
        <TooltipContent>{{ connectionEndpoint }}</TooltipContent>
      </Tooltip>

      <!-- Active database / schema -->
      <Tooltip>
        <TooltipTrigger as-child>
          <span data-navicat-status-database class="hidden min-w-0 max-w-[180px] items-center gap-1 truncate md:inline-flex">
            <Layers class="h-3 w-3 shrink-0 opacity-75" aria-hidden="true" />
            <span class="truncate">{{ activeDatabaseSchema }}</span>
          </span>
        </TooltipTrigger>
        <TooltipContent>{{ activeDatabaseSchema }}</TooltipContent>
      </Tooltip>
    </div>

    <!-- Right status controls -->
    <div class="flex shrink-0 items-center gap-3">
      <span data-navicat-status-tabs class="shrink-0 whitespace-nowrap tabular-nums">
        {{ tabsCountText }}
      </span>

      <span class="h-3 w-px shrink-0 bg-[var(--navicat-border,var(--border))]" aria-hidden="true" />

      <Tooltip>
        <TooltipTrigger as-child>
          <button
            data-navicat-status-theme-toggle
            type="button"
            class="navicat-statusbar-button inline-flex h-[18px] items-center gap-1 rounded-[2px] px-1 text-[11px] leading-none transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring"
            :aria-label="toggleThemeLabel"
            @click="toggleLightDarkTheme"
          >
            <Sun v-if="isDark" class="h-3 w-3 shrink-0" />
            <Moon v-else class="h-3 w-3 shrink-0" />
          </button>
        </TooltipTrigger>
        <TooltipContent>{{ toggleThemeLabel }}</TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger as-child>
          <button
            data-navicat-status-restore-dbx
            type="button"
            class="navicat-statusbar-button inline-flex h-[18px] items-center gap-1 rounded-[2px] px-1.5 text-[11px] leading-none whitespace-nowrap transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring"
            :aria-label="restoreDbxTooltip"
            @click="emit('switch-to-dbx-shell')"
          >
            <LayoutPanelLeft class="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{{ restoreDbxLabel }}</span>
          </button>
        </TooltipTrigger>
        <TooltipContent>{{ restoreDbxTooltip }}</TooltipContent>
      </Tooltip>
    </div>
  </footer>
</template>

<style scoped>
.navicat-statusbar {
  background: var(--navicat-statusbar-bg, var(--dbx-chrome, var(--muted)));
  border-top: 1px solid var(--navicat-border-subtle, var(--border));
  color: var(--muted-foreground);
}

.navicat-statusbar-button:hover {
  background: var(--navicat-hover-bg, var(--accent));
  color: var(--foreground);
}
</style>
