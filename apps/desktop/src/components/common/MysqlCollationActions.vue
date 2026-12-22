<script setup lang="ts">
import { ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Search, Wrench } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import * as api from "@/lib/backend/api";
import { formatError } from "@/lib/backend/errorUtils";

const props = withDefaults(
  defineProps<{
    target: { connectionId: string; database: string; clientSessionId?: string; txnSessionId?: string };
    canEditParameters?: boolean;
  }>(),
  { canEditParameters: true },
);
const emit = defineEmits<{ editParameters: [connectionId: string] }>();
const { t } = useI18n();
const open = ref(false);
const values = ref<string[]>([]);
const error = ref("");
const variables = ["character_set_connection", "collation_connection"];
const sql = "SELECT @@session.character_set_connection, @@session.collation_connection";

watch(
  () => props.target,
  () => {
    open.value = false;
  },
);
watch(open, async (visible, _, onCleanup) => {
  if (!visible) return;
  let stale = false;
  onCleanup(() => {
    stale = true;
  });
  values.value = [];
  error.value = "";
  const { connectionId, database, clientSessionId, txnSessionId } = props.target;
  try {
    const result = txnSessionId ? (await api.executeInManualTransaction(txnSessionId, sql, database, undefined, 1))[0] : await api.executeQuery(connectionId, database, sql, undefined, undefined, { clientSessionId, maxRows: 1 });
    if (stale) return;
    const row = result?.rows[0];
    if (result?.execution_error || !row || !variables.every((_, index) => typeof row[index] === "string")) {
      error.value = result?.execution_error ? String(row?.[0] || t("common.failed")) : t("common.noResults");
      return;
    }
    values.value = row.map(String);
  } catch (cause) {
    if (!stale) error.value = formatError(cause);
  }
});
</script>

<template>
  <Popover v-model:open="open">
    <PopoverTrigger as-child>
      <Button variant="outline" size="sm" class="max-w-full h-auto min-h-7 whitespace-normal text-xs"> <Search />{{ t("editor.viewSessionCollation") }} </Button>
    </PopoverTrigger>
    <PopoverContent side="top" class="w-fit max-w-[min(26rem,90vw)] max-h-52 overflow-auto text-xs" :aria-label="t('editor.viewSessionCollation')" aria-live="polite">
      <p v-if="error" class="select-text break-words text-destructive">{{ error }}</p>
      <dl v-else-if="values.length" data-native-clipboard class="grid gap-2 font-mono select-text">
        <div v-for="(name, index) in variables" :key="name" class="flex flex-wrap justify-between gap-x-4">
          <dt class="text-muted-foreground">{{ name }}</dt>
          <dd>{{ values[index] }}</dd>
        </div>
      </dl>
      <span v-else>{{ t("common.loading") }}</span>
    </PopoverContent>
  </Popover>
  <Button v-if="canEditParameters" variant="outline" size="sm" class="max-w-full h-auto min-h-7 whitespace-normal text-xs" @click="emit('editParameters', target.connectionId)"> <Wrench />{{ t("editor.editConnectionParameters") }} </Button>
</template>
