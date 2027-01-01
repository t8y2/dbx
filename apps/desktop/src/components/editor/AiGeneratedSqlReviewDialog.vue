<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { AiConversationBinding } from "@/lib/ai/aiConversationBinding";
import { classifyAiSqlExecution } from "@/lib/ai/aiSqlExecutionPolicy";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { sqlServerQualifiesSqlWithTabSchema } from "@/lib/database/jdbcDialect";
import { assessProductionSql } from "@/lib/database/productionSafety";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";

const props = defineProps<{ blocks: string[]; target: AiConversationBinding }>();
const emit = defineEmits<{ close: []; execute: [sql: string, tabId: string] }>();
const { t } = useI18n();
const queries = useQueryStore();
const connections = useConnectionStore();
const connection = computed(() => connections.getConfig(props.target.connectionId));
const fingerprint = connection.value && connectionConfigFingerprint(connection.value);
const isSqlServer = computed(() => sqlServerQualifiesSqlWithTabSchema(connection.value));
const selection = ref(0);
const sql = computed(() => props.blocks[selection.value] ?? "");
const tabId = ref("");
let settled = false;

const warning = computed(() => {
  const config = connection.value;
  const target = props.target;
  if (!config || connectionConfigFingerprint(config) !== fingerprint || !sql.value) return t("settings.aiSqlReviewChanged");
  if (!tabId.value) return "";
  const tab = queries.tabs.find((item) => item.id === tabId.value);
  if (!tab || queries.activeTabId !== tab.id || tab.mode !== "query" || tab.isExecuting || tab.txnSessionId || tab.connectionId !== target.connectionId || tab.database !== target.database || (tab.schema || "") !== (target.schema || "") || tab.catalog || tab.sql !== sql.value)
    return t("settings.aiSqlReviewChanged");
  // SQL Server只有显式限定的Schema才参与未限定表名的解析。
  if (isSqlServer.value && (tab.schemaQualifiesSql === true) !== !!target.schema) return t("settings.aiSqlReviewChanged");
  const risk = classifyAiSqlExecution(sql.value, config, target.database);
  if (risk.action === "block") return t("ai.autoSqlBlocked");
  const production = assessProductionSql(sql.value, config, target.database);
  if (production.active && production.isMutation) return t("production.aiReviewRequired");
  if (config.read_only && risk.category !== "read") return t("connection.readOnlyExplanation");
  return "";
});

function openDraft() {
  if (settled || tabId.value || warning.value) return;
  const { connectionId, database, schema } = props.target;
  // 先建空白标签再写草稿，使取消执行后的文本仍按未保存查询处理。
  const id = queries.createTab(connectionId, database, undefined, "query", schema, undefined, undefined, { forceNew: true, schemaQualifiesSql: isSqlServer.value && !!schema });
  queries.updateSql(id, sql.value);
  tabId.value = id;
}

function finish(execute = false) {
  if (settled || (execute && (!tabId.value || warning.value))) return;
  settled = true;
  emit("close");
  if (execute) emit("execute", sql.value, tabId.value);
}

onMounted(() => {
  if (props.blocks.length === 1) openDraft();
});
</script>

<template>
  <Dialog :open="true" @update:open="!$event && finish()">
    <DialogContent class="sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle>{{ tabId ? t("settings.aiSqlReviewConfirm") : t("settings.aiSqlReviewChoose") }}</DialogTitle>
        <DialogDescription>{{ [connection?.name, target.database, target.schema].filter(Boolean).join(" / ") }}</DialogDescription>
      </DialogHeader>
      <select v-if="!tabId && blocks.length > 1" v-model="selection" class="min-w-0 rounded border bg-background px-2 py-1.5 text-sm" :aria-label="t('settings.aiSqlReviewChoose')">
        <option v-for="(block, index) in blocks" :key="index" :value="index">{{ index + 1 }} · {{ block.slice(0, 90) }}</option>
      </select>
      <pre class="max-h-[48vh] overflow-auto whitespace-pre-wrap break-all rounded-md border bg-muted/40 p-3 text-sm" dir="ltr">{{ sql }}</pre>
      <p v-if="warning" role="alert" class="text-sm text-destructive">{{ warning }}</p>
      <DialogFooter>
        <Button variant="outline" @click="finish()">{{ t("common.cancel") }}</Button>
        <Button v-if="!tabId" :disabled="!!warning" @click="openDraft">{{ t("contextMenu.newQuery") }}</Button>
        <Button v-else :disabled="!!warning" @click="finish(true)">{{ t("ai.executeSql") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
