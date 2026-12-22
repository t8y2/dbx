<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { Clipboard, Loader2, RefreshCw, Zap } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/composables/useToast";
import { translateBackendError } from "@/i18n/backend-errors";
import { getSqlServerServerTriggerDefinition } from "@/lib/backend/api";
import { copyToClipboard } from "@/lib/common/clipboard";
import { sqlServerServerTriggerDefinitionMessageKey } from "@/lib/database/sqlServerServerObjects";
import type { TreeNode } from "@/types/database";
import type { SqlServerServerTriggerDefinition, SqlServerServerTriggerInfo } from "@/types/sqlServerServerObjects";

const props = defineProps<{ node: TreeNode }>();
const open = defineModel<boolean>("open", { required: true });

const { t } = useI18n();
const { toast } = useToast();
const loading = ref(false);
const error = ref("");
const result = ref<SqlServerServerTriggerDefinition | null>(null);
let requestId = 0;

const trigger = computed(() => props.node.meta as SqlServerServerTriggerInfo | undefined);
const unavailableKey = computed(() => (result.value ? sqlServerServerTriggerDefinitionMessageKey(result.value) : null));
const definition = computed(() => (unavailableKey.value ? "" : (result.value?.definition ?? "")));

async function load() {
  const { connectionId, label } = props.node;
  if (!connectionId) return;
  const request = ++requestId;
  loading.value = true;
  error.value = "";
  result.value = null;
  try {
    const loaded = await getSqlServerServerTriggerDefinition(connectionId, label);
    if (request === requestId) result.value = loaded;
  } catch (e) {
    if (request === requestId) error.value = translateBackendError(t, e);
  } finally {
    if (request === requestId) loading.value = false;
  }
}

async function copyDefinition() {
  try {
    await copyToClipboard(definition.value);
    toast(t("grid.copied"), 2000);
  } catch (e) {
    toast(translateBackendError(t, e), 5000);
  }
}

watch(
  () => [open.value, props.node.connectionId, props.node.label] as const,
  ([isOpen]) => {
    if (isOpen) void load();
    else requestId++;
  },
  { immediate: true },
);
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="sm:max-w-3xl">
      <DialogHeader>
        <DialogTitle class="flex min-w-0 items-center gap-2 pr-8">
          <Zap class="h-4 w-4 shrink-0 text-orange-400" />
          <span class="truncate">{{ t("tree.serverTrigger.title") }} - {{ props.node.label }}</span>
        </DialogTitle>
      </DialogHeader>

      <dl class="grid grid-cols-[7rem_minmax(0,1fr)] gap-y-1.5 text-sm">
        <dt class="text-muted-foreground">{{ t("tree.serverTrigger.status") }}</dt>
        <dd data-server-trigger-status>{{ t(trigger?.enabled === false ? "tree.serverTrigger.disabled" : "tree.serverTrigger.enabled") }}</dd>
        <dt class="text-muted-foreground">{{ t("tree.serverTrigger.events") }}</dt>
        <dd class="min-w-0 break-words font-mono text-xs leading-5">{{ trigger?.events.join(", ") || "-" }}</dd>
        <dt class="text-muted-foreground">{{ t("tree.serverTrigger.createdAt") }}</dt>
        <dd>{{ trigger?.created_at || "-" }}</dd>
        <dt class="text-muted-foreground">{{ t("tree.serverTrigger.modifiedAt") }}</dt>
        <dd>{{ trigger?.modified_at || "-" }}</dd>
      </dl>

      <div>
        <div class="mb-1 text-xs text-muted-foreground">{{ t("tree.serverTrigger.definition") }}</div>
        <div v-if="loading" class="flex min-h-32 items-center justify-center rounded-md border">
          <Loader2 class="h-4 w-4 animate-spin text-muted-foreground" />
        </div>
        <div v-else-if="error" role="alert" class="flex min-h-32 flex-col items-center justify-center gap-3 rounded-md border p-4 text-sm">
          <p class="break-words text-destructive">{{ error }}</p>
          <Button variant="outline" size="sm" @click="load">
            <RefreshCw class="h-4 w-4" />
            {{ t("common.retry") }}
          </Button>
        </div>
        <p v-else-if="unavailableKey" role="status" class="rounded-md border bg-muted/30 p-4 text-sm text-muted-foreground">{{ t(unavailableKey) }}</p>
        <pre v-else class="max-h-[50vh] select-text overflow-auto rounded-md border bg-muted/30 p-3 text-xs"><code>{{ definition }}</code></pre>
      </div>

      <DialogFooter>
        <Button variant="outline" @click="open = false">{{ t("common.close") }}</Button>
        <Button variant="outline" :disabled="!definition" @click="copyDefinition">
          <Clipboard class="h-4 w-4" />
          {{ t("grid.copyDdl") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
