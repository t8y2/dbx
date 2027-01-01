<script setup lang="ts">
import { ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import DangerConfirmDialog from "@/components/editor/DangerConfirmDialog.vue";
import { useToast } from "@/composables/useToast";
import { translateBackendError } from "@/i18n/backend-errors";
import { executeSqlServerCreate } from "@/lib/sqlserver/executeSqlServerCreate";
import { useConnectionStore } from "@/stores/connectionStore";

/** Asks before deleting an instance-level object, and stays open when that fails. */
const props = defineProps<{ connectionId: string; title: string; message: string; statement: string; done: string; refresh: () => Promise<unknown> }>();
const open = defineModel<boolean>("open", { required: true });

const { t } = useI18n();
const { toast } = useToast();
const connectionStore = useConnectionStore();
const running = ref(false);
const error = ref("");

watch(open, () => (error.value = ""));

async function drop() {
  const connection = connectionStore.getConfig(props.connectionId);
  if (!connection || running.value) return;
  const { statement, title, done, refresh } = props;
  running.value = true;
  error.value = "";
  try {
    if (!(await executeSqlServerCreate({ connection, database: "master", buildScript: () => ({ transactional: false, statements: [statement] }), source: title, scope: "connection" }))) return;
  } catch (cause) {
    error.value = translateBackendError(t, cause);
    return;
  } finally {
    running.value = false;
  }
  open.value = false;
  toast(done, 3000);
  // The object is gone; only the list can still be out of date.
  await refresh().catch((cause) => toast(translateBackendError(t, cause), 5000));
}
</script>

<template>
  <DangerConfirmDialog v-model:open="open" :title="title" :message="message" :sql="statement" :confirm-label="t('common.delete')" :loading="running" :close-on-confirm="false" initial-focus="cancel" @confirm="drop">
    <template #options>
      <p v-if="error" role="alert" class="mb-3 max-h-24 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">{{ error }}</p>
    </template>
  </DangerConfirmDialog>
</template>
