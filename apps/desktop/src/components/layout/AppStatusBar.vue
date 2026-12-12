<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { PanelLeft } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import LightTooltip from "@/components/ui/LightTooltip.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";

const props = withDefaults(
  defineProps<{
    sidebarOpen?: boolean;
    appVersion?: string;
  }>(),
  {
    sidebarOpen: true,
    appVersion: "",
  },
);

const emit = defineEmits<{
  "toggle-sidebar": [];
}>();

const { t } = useI18n();
const connectionStore = useConnectionStore();
const queryStore = useQueryStore();

const activeTab = computed(() => queryStore.tabs.find((item) => item.id === queryStore.activeTabId));

const activeWindowConnection = computed(() => {
  const connectionId = activeTab.value?.connectionId || connectionStore.activeConnectionId;
  return connectionId ? connectionStore.getConfig(connectionId) : undefined;
});

const activeConnectionEndpoint = computed(() => {
  const connection = activeWindowConnection.value;
  if (!connection) return "";
  const host = connection.host?.trim();
  return host ? `${host}:${connection.port}` : "";
});

const activeDatabaseContext = computed(() => {
  const database = activeTab.value?.database?.trim() || activeWindowConnection.value?.database?.trim() || "";
  const schema = activeTab.value?.schema?.trim() || "";
  if (database && schema && schema !== database) return `${database}.${schema}`;
  return database || schema;
});

const connectionStatus = computed<"connected" | "connecting" | "idle">(() => {
  const id = activeWindowConnection.value?.id;
  if (!id) return "idle";
  if (connectionStore.connectingIds.has(id)) return "connecting";
  if (connectionStore.connectedIds.has(id)) return "connected";
  return "idle";
});

const statusDotClass = computed(() => {
  if (connectionStatus.value === "connected") return "bg-emerald-500";
  if (connectionStatus.value === "connecting") return "bg-amber-500 animate-pulse";
  return "bg-muted-foreground/40";
});

const activeDbTypeLabel = computed(() => {
  const dbType = activeWindowConnection.value?.db_type?.trim();
  return dbType ? dbType.toUpperCase() : "";
});

const connectedCount = computed(() => connectionStore.connectedIds.size);

const sidebarToggleLabel = computed(() => (props.sidebarOpen ? t("sidebar.collapse") : t("sidebar.expand")));
</script>

<template>
  <footer data-app-status-bar class="app-status-bar h-8 shrink-0 w-full flex items-center justify-between gap-2 border-t border-border px-3 text-xs leading-none text-muted-foreground select-none">
    <div data-status-bar-left class="flex min-w-0 items-center gap-2">
      <LightTooltip :text="sidebarToggleLabel" side="top" :delay="0" :close-delay="0" nowrap>
        <Button variant="ghost" size="icon" data-status-bar-sidebar-toggle class="h-6 w-6 shrink-0 rounded-[6px] text-muted-foreground hover:text-foreground" :aria-label="sidebarToggleLabel" :aria-pressed="sidebarOpen" @click="emit('toggle-sidebar')">
          <PanelLeft class="h-3.5 w-3.5" />
        </Button>
      </LightTooltip>

      <span class="h-3.5 w-px shrink-0 bg-border/80" aria-hidden="true" />

      <div class="flex min-w-0 items-center gap-1.5" :title="activeWindowConnection?.name || undefined">
        <span data-status-bar-connection-dot :data-status="connectionStatus" class="h-1.5 w-1.5 shrink-0 rounded-full transition-colors" :class="statusDotClass" aria-hidden="true" />
        <template v-if="activeWindowConnection">
          <span data-status-bar-connection-name class="max-w-[200px] truncate font-medium text-foreground/90">
            {{ activeWindowConnection.name }}
          </span>
          <template v-if="activeConnectionEndpoint">
            <span class="shrink-0 text-muted-foreground/50" aria-hidden="true">·</span>
            <span data-status-bar-connection-endpoint class="min-w-0 truncate font-mono tabular-nums text-muted-foreground">
              {{ activeConnectionEndpoint }}
            </span>
          </template>
          <template v-if="activeDatabaseContext">
            <span class="shrink-0 text-muted-foreground/50" aria-hidden="true">/</span>
            <span data-status-bar-database class="max-w-[180px] truncate font-mono text-muted-foreground">
              {{ activeDatabaseContext }}
            </span>
          </template>
        </template>
        <span v-else data-status-bar-idle class="truncate text-muted-foreground/70">
          {{ t("sidebar.noConnections") }}
        </span>
      </div>
    </div>

    <div data-status-bar-right class="flex shrink-0 items-center gap-2 tabular-nums">
      <span v-if="activeDbTypeLabel" data-status-bar-db-type class="text-[11px] font-medium tracking-wide text-muted-foreground/80">
        {{ activeDbTypeLabel }}
      </span>
      <span v-if="connectedCount > 0" data-status-bar-connected-count class="inline-flex items-center gap-1 text-[11px] text-muted-foreground/80">
        <span class="h-1.5 w-1.5 rounded-full bg-emerald-500/80" aria-hidden="true" />
        <span>{{ connectedCount }}</span>
      </span>
      <span v-if="appVersion" data-status-bar-version class="text-[11px] text-muted-foreground/60"> v{{ appVersion }} </span>
    </div>
  </footer>
</template>
