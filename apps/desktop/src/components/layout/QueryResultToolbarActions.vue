<script setup lang="ts">
import { computed, onScopeDispose, ref } from "vue";
import { Archive, ChevronDown, GitBranch, Gauge, Loader2, PlugZap } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import LightTooltip from "@/components/ui/LightTooltip.vue";
import * as api from "@/lib/backend/api";
import { createFrontendPluginRegistry, type PluginContributionEntry } from "@/lib/plugins/frontendPlugin";
import type { InstalledPlugin, PluginResultViewContribution } from "@/types/database";

type OutputView = "result" | "graph" | "summary" | "explain" | "chart" | "messages" | "profile";

const props = withDefaults(
  defineProps<{
    activeView: OutputView;
    canShowExplain: boolean;
    canShowProfile: boolean;
    canExportArchive: boolean;
    archiveExporting: boolean;
    compact?: boolean;
    hasResult?: boolean;
    resultKey?: string;
  }>(),
  { compact: false, hasResult: false },
);

const emit = defineEmits<{
  selectExplain: [];
  selectProfile: [];
  exportArchive: [compact?: boolean];
  openResultView: [pluginId: string, contributionId: string, label: string];
}>();

const { t, locale: appLocale } = useI18n();

const installedPlugins = ref<InstalledPlugin[]>([]);
const resultViews = computed<PluginContributionEntry<PluginResultViewContribution>[]>(() => createFrontendPluginRegistry(installedPlugins.value, appLocale.value).listResultViews());
const singleView = computed(() => (props.hasResult && resultViews.value.length === 1 ? resultViews.value[0] : undefined));
let registryRequest = 0;
let appliedRegistryRequest = 0;

function openView(view: PluginContributionEntry<PluginResultViewContribution> | undefined) {
  if (!view || !props.hasResult || !resultViews.value.includes(view)) return;
  emit("openResultView", view.plugin.manifest.id, view.contribution.id, view.contribution.label);
}

async function refreshInstalledPlugins() {
  const request = ++registryRequest;
  try {
    const plugins = await api.listPlugins();
    if (request < appliedRegistryRequest) return;
    installedPlugins.value = plugins.filter((plugin) => plugin.compatibility.compatible);
    appliedRegistryRequest = request;
  } catch {
    // Keep the previous list: an empty registry would drop live plugin result-view entries.
  }
}

// Plugin install/update/uninstall from the Plugin Center broadcasts this event;
// without it the toolbar keeps the mount-time snapshot until DBX restarts.
const onPluginsChanged = () => void refreshInstalledPlugins();
window.addEventListener("dbx:plugins-changed", onPluginsChanged);
onScopeDispose(() => window.removeEventListener("dbx:plugins-changed", onPluginsChanged));
void refreshInstalledPlugins();
</script>

<template>
  <div data-query-result-toolbar-actions class="flex shrink-0 items-center gap-1 border-r px-1">
    <slot />
    <LightTooltip :text="t('explain.title')" :disabled="!compact" side="bottom" :delay="0" :close-delay="0" nowrap>
      <Button
        size="sm"
        :variant="activeView === 'explain' ? 'secondary' : 'ghost'"
        class="h-5 shrink-0 text-xs leading-none"
        :class="compact ? 'w-6 gap-0 px-0' : 'gap-1 px-2'"
        :title="t('explain.title')"
        :aria-label="t('explain.title')"
        :aria-pressed="activeView === 'explain'"
        :disabled="!canShowExplain"
        @click="emit('selectExplain')"
      >
        <GitBranch class="block h-3.5 w-3.5 self-center" />
        <span v-if="!compact" class="inline-flex h-4 items-center leading-none">{{ t("explain.title") }}</span>
      </Button>
    </LightTooltip>

    <LightTooltip v-if="canShowProfile" :text="t('profile.title')" :disabled="!compact" side="bottom" :delay="0" :close-delay="0" nowrap>
      <Button
        size="sm"
        :variant="activeView === 'profile' ? 'secondary' : 'ghost'"
        class="h-5 shrink-0 text-xs leading-none"
        :class="compact ? 'w-6 gap-0 px-0' : 'gap-1 px-2'"
        :title="t('profile.title')"
        :aria-label="t('profile.title')"
        :aria-pressed="activeView === 'profile'"
        @click="emit('selectProfile')"
      >
        <Gauge class="block h-3.5 w-3.5 self-center" />
        <span v-if="!compact" class="inline-flex h-4 items-center leading-none">{{ t("profile.title") }}</span>
      </Button>
    </LightTooltip>

    <LightTooltip v-if="canExportArchive" :text="t('tabs.exportResultArchive')" :disabled="!compact" side="bottom" :delay="0" :close-delay="0" nowrap>
      <Button
        variant="ghost"
        size="sm"
        class="h-5 shrink-0 text-xs leading-none text-muted-foreground hover:text-foreground"
        :class="compact ? 'w-6 gap-0 px-0' : 'gap-1 px-2'"
        :title="t('tabs.exportResultArchive')"
        :aria-label="t('tabs.exportResultArchive')"
        :aria-busy="archiveExporting"
        :disabled="archiveExporting"
        @click="emit('exportArchive')"
      >
        <Loader2 v-if="archiveExporting" class="block h-3.5 w-3.5 self-center animate-spin" />
        <Archive v-else class="block h-3.5 w-3.5 self-center" />
        <span v-if="!compact" class="inline-flex h-4 items-center leading-none">{{ t("tabs.exportResultArchive") }}</span>
      </Button>
    </LightTooltip>
    <DropdownMenu v-if="canExportArchive">
      <DropdownMenuTrigger as-child>
        <Button variant="ghost" size="sm" class="-ml-1 h-5 w-4 shrink-0 px-0" :disabled="archiveExporting" :aria-label="t('tabs.exportCompactArchive')" :title="t('tabs.exportCompactArchive')">
          <ChevronDown class="size-3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem @select="emit('exportArchive')">{{ t("tabs.exportResultArchive") }}</DropdownMenuItem>
        <DropdownMenuItem @select="emit('exportArchive', true)">{{ t("tabs.exportCompactArchive") }}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    <LightTooltip v-if="singleView" :text="t('pluginPlatform.openResultView', { label: singleView.contribution.label })" :disabled="!compact" side="bottom" :delay="0" :close-delay="0" nowrap>
      <Button
        variant="ghost"
        size="sm"
        class="h-5 shrink-0 text-xs leading-none text-muted-foreground hover:text-foreground"
        :class="compact ? 'w-6 gap-0 px-0' : 'gap-1 px-2'"
        :title="t('pluginPlatform.openResultView', { label: singleView.contribution.label })"
        :aria-label="t('pluginPlatform.openResultView', { label: singleView.contribution.label })"
        @click="openView(singleView)"
      >
        <PlugZap class="block h-3.5 w-3.5 self-center" />
        <span v-if="!compact" class="inline-flex h-4 items-center leading-none">{{ singleView.contribution.label }}</span>
      </Button>
    </LightTooltip>
    <DropdownMenu v-else-if="hasResult && resultViews.length > 1" :key="resultKey">
      <DropdownMenuTrigger as-child>
        <Button variant="ghost" size="sm" class="h-5 shrink-0 text-xs leading-none text-muted-foreground hover:text-foreground" :class="compact ? 'w-6 gap-0 px-0' : 'gap-1 px-2'" :title="t('pluginPlatform.shortcutsHeading')" :aria-label="t('pluginPlatform.shortcutsHeading')">
          <PlugZap class="block h-3.5 w-3.5 self-center" />
          <template v-if="!compact">
            {{ t("pluginPlatform.shortcutsHeading") }}
            <ChevronDown class="size-3" />
          </template>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" class="w-64 max-w-[calc(100vw-1rem)]">
        <DropdownMenuItem v-for="view in resultViews" :key="JSON.stringify([view.plugin.manifest.id, view.contribution.id])" class="flex-col items-start gap-0.5" :title="view.contribution.label + ' · ' + view.plugin.manifest.id + ' / ' + view.contribution.id" @select="openView(view)">
          <span class="max-w-full truncate">{{ view.contribution.label }}</span>
          <span class="max-w-full truncate text-xs text-muted-foreground">{{ view.plugin.manifest.id }} / {{ view.contribution.id }}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  </div>
</template>
