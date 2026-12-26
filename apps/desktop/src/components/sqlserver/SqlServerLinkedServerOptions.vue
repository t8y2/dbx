<script setup lang="ts">
import { useI18n } from "vue-i18n";
import { Input } from "@/components/ui/input";
import type { LinkedServerForm } from "@/lib/sqlserver/sqlServerLinkedServerScript";
import SqlServerFormRow from "./SqlServerFormRow.vue";

const form = defineModel<LinkedServerForm>({ required: true });
defineProps<{ invalidTimeout?: boolean }>();

const { t } = useI18n();
const flags = ["dataAccess", "rpc", "rpcOut", "promoteRpcTransactions", "collationCompatible", "useRemoteCollation", "lazySchemaValidation"] as const;
const fields = [
  ["collationName", "text"],
  ["connectTimeout", "number"],
  ["queryTimeout", "number"],
] as const;
</script>

<template>
  <div class="space-y-2.5">
    <label v-for="field in flags" :key="field" class="flex items-center gap-2"><input v-model="form[field]" type="checkbox" :data-field="field" class="h-3.5 w-3.5 shrink-0 accent-primary" />{{ t(`tree.linkedServer.${field}`) }}</label>
  </div>
  <div class="space-y-3 border-t pt-3">
    <SqlServerFormRow v-for="[field, type] in fields" :key="field" :label="t(`tree.linkedServer.${field}`)" :for="`linked-server-${field}`">
      <Input :id="`linked-server-${field}`" v-model="form[field]" class="w-full" :type="type" :min="type === 'number' ? 0 : undefined" :disabled="field === 'collationName' && form.collationCompatible" :data-field="field" />
    </SqlServerFormRow>
    <SqlServerFormRow>
      <p v-if="invalidTimeout" class="text-xs text-destructive">{{ t("tree.linkedServer.invalidTimeout") }}</p>
      <p v-else class="text-xs text-muted-foreground">{{ t("tree.linkedServer.timeoutHint") }}</p>
    </SqlServerFormRow>
  </div>
</template>
