<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Loader2, ShieldCheck } from "@lucide/vue";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import SqlPreviewPanel from "@/components/editor/SqlPreviewPanel.vue";
import { getSqlServerSecurityDetail } from "@/lib/backend/api";
import { sqlServerSecurityKindLabel } from "@/lib/database/sqlServerSecurity";
import type { TreeNode } from "@/types/database";
import type { SqlServerSecurityDetail } from "@/types/sqlServerSecurity";

const props = defineProps<{ node: TreeNode }>();
const { t } = useI18n();

const open = ref(false);
const loading = ref(false);
const error = ref("");
const detail = ref<SqlServerSecurityDetail | null>(null);
let serial = 0;

const roleLists = computed(() => {
  const value = detail.value;
  if (!value) return [];
  return [
    { key: "members", names: value.members },
    { key: "memberOf", names: value.member_of },
  ].flatMap(({ key, names }) => (names ? [{ key, names }] : []));
});

// Everyone belongs to public, but the catalog lists no member rows for it.
function emptyText(key: string): string {
  return key === "members" && detail.value?.name === "public" ? t("sqlServerSecurity.publicMembers") : "-";
}

function displayValue(value: string | boolean): string {
  if (typeof value === "string") return value;
  return t(value ? "sqlServerSecurity.yes" : "sqlServerSecurity.no");
}

async function show() {
  const { connectionId, database, sqlServerSecurityKind: kind, label } = props.node;
  if (!connectionId || !kind) return;
  const request = ++serial;
  open.value = true;
  loading.value = true;
  error.value = "";
  detail.value = null;
  try {
    const result = await getSqlServerSecurityDetail(connectionId, kind, label, database);
    if (request === serial) detail.value = result;
  } catch (cause) {
    if (request === serial) error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (request === serial) loading.value = false;
  }
}

onBeforeUnmount(() => {
  serial++;
});

defineExpose({ show });
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="flex max-h-[min(85vh,760px)] w-[calc(100vw-2rem)] max-w-3xl flex-col overflow-hidden">
      <DialogHeader>
        <DialogTitle class="flex min-w-0 items-center gap-2 pr-8">
          <ShieldCheck class="h-4 w-4 shrink-0 text-primary" />
          <span class="truncate" :title="node.label">{{ node.label }}</span>
          <Badge v-if="node.sqlServerSecurityKind" variant="outline" class="shrink-0">{{ t(sqlServerSecurityKindLabel(node.sqlServerSecurityKind)) }}</Badge>
        </DialogTitle>
      </DialogHeader>

      <div v-if="loading" class="flex min-h-40 items-center justify-center" role="status"><Loader2 class="h-5 w-5 animate-spin" :aria-label="t('common.loading')" /></div>
      <div v-else-if="error" class="min-h-0 overflow-auto whitespace-pre-wrap break-words text-sm text-destructive" role="alert">{{ error }}</div>
      <div v-else-if="detail" class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
        <dl class="shrink-0 rounded-md border text-sm">
          <div v-for="property in detail.properties" :key="property.key" class="grid grid-cols-[10rem_minmax(0,1fr)] border-b px-3 py-2 last:border-b-0">
            <dt class="text-muted-foreground">{{ t(`sqlServerSecurity.properties.${property.key}`) }}</dt>
            <dd class="min-w-0 break-words">{{ displayValue(property.value) }}</dd>
          </div>
          <div v-for="list in roleLists" :key="list.key" class="grid grid-cols-[10rem_minmax(0,1fr)] border-b px-3 py-2 last:border-b-0" :data-list="list.key">
            <dt class="text-muted-foreground">{{ t(`sqlServerSecurity.${list.key}`) }}</dt>
            <dd class="flex max-h-40 min-w-0 flex-wrap gap-1 overflow-y-auto">
              <Badge v-for="name in list.names" :key="name" variant="secondary" class="max-w-full break-all">{{ name }}</Badge>
              <span v-if="list.names.length === 0">{{ emptyText(list.key) }}</span>
            </dd>
          </div>
        </dl>
        <SqlPreviewPanel :sql="detail.ddl" class="h-56 shrink-0" @close="open = false" />
      </div>

      <DialogFooter>
        <Button variant="outline" @click="open = false">{{ t("common.close") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
