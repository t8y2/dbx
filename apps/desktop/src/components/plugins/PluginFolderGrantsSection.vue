<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { FolderOpen, Loader2, TriangleAlert, X } from "@lucide/vue";
import * as api from "@/lib/backend/api";
import { Button } from "@/components/ui/button";
import { useToast } from "@/composables/useToast";
import type { InstalledPlugin } from "@/types/database";

/**
 * Project folder grants saved for one plugin. The host keeps the folders a
 * plugin was allowed to open through the native dialog, so it can reopen them
 * later without asking again. This card lists those grants (masked labels only,
 * real paths never reach the frontend) and lets the user revoke each of them, so
 * the plugin has to ask again the next time it needs that folder.
 */
const props = defineProps<{ plugin: InstalledPlugin }>();

const { t } = useI18n();
const { toast } = useToast();

const pluginId = computed(() => props.plugin.manifest.id);

type FolderGrant = Awaited<ReturnType<typeof api.recentPluginLocalFolders>>[number];

const grants = ref<FolderGrant[]>([]);
const revoking = ref<string | null>(null);

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function load() {
  grants.value = [];
  const id = pluginId.value;
  const current = await api.recentPluginLocalFolders(id).catch(() => [] as FolderGrant[]);
  // The selection may have moved on while the request was in flight.
  if (id !== pluginId.value) return;
  grants.value = current;
}

async function revokeGrant(grant: FolderGrant) {
  if (revoking.value !== null) return;
  revoking.value = grant.id;
  try {
    // The host reports whether the saved grant was actually removed. A failed
    // write leaves the record on disk, where `openFolderRef` would still accept
    // it, so the row stays and the user is told instead of seeing a folder that
    // looks revoked but is not.
    const revoked = await api.forgetPluginLocalFolderGrant(pluginId.value, grant.id);
    if (!revoked) {
      toast(t("pluginPlatform.folderGrants.revokeFailed", { message: t("pluginPlatform.folderGrants.revokeNotPersisted") }), 5000);
      return;
    }
    grants.value = grants.value.filter((item) => item.id !== grant.id);
  } catch (error) {
    toast(t("pluginPlatform.folderGrants.revokeFailed", { message: errorText(error) }), 5000);
  } finally {
    revoking.value = null;
  }
}

watch(pluginId, () => void load(), { immediate: true });
</script>

<template>
  <section class="space-y-3 rounded-lg border p-4" data-plugin-folder-grants>
    <div class="flex min-w-0 items-start gap-2">
      <FolderOpen class="mt-0.5 size-4 shrink-0 text-primary" />
      <div class="min-w-0">
        <div class="text-sm font-medium">{{ t("pluginPlatform.folderGrants.title") }}</div>
        <p class="mt-1 text-xs leading-5 text-muted-foreground">{{ t("pluginPlatform.folderGrants.description") }}</p>
      </div>
    </div>
    <div v-if="!grants.length" class="rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground">{{ t("pluginPlatform.folderGrants.none") }}</div>
    <ul v-else class="divide-y rounded-md border">
      <li v-for="grant in grants" :key="grant.id" class="flex items-center gap-2 px-3 py-2">
        <div class="min-w-0 flex-1 truncate font-mono text-xs">{{ grant.label }}</div>
        <span v-if="grant.needsConfirmation" class="flex shrink-0 items-center gap-1 text-xs text-amber-700 dark:text-amber-300">
          <TriangleAlert class="size-3" />
          {{ t("pluginPlatform.folderGrants.needsConfirmation") }}
        </span>
        <Button size="sm" variant="ghost" class="h-6 gap-1 px-2 text-xs text-destructive" :disabled="revoking !== null" :aria-label="t('pluginPlatform.folderGrants.revoke')" :title="t('pluginPlatform.folderGrants.revoke')" @click="revokeGrant(grant)">
          <Loader2 v-if="revoking === grant.id" class="size-3 animate-spin" />
          <X v-else class="size-3" />
        </Button>
      </li>
    </ul>
  </section>
</template>
