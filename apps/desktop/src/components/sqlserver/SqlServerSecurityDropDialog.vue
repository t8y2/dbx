<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Loader2 } from "@lucide/vue";
import DangerConfirmDialog from "@/components/editor/DangerConfirmDialog.vue";
import { executeSqlServerCreate } from "@/lib/sqlserver/executeSqlServerCreate";
import { isServerSecurityObject } from "@/lib/sqlserver/sqlServerSecurityCreate";
import { loadSqlServerDropFindings, sqlServerSecurityDropStatement, type SqlServerDropFinding } from "@/lib/sqlserver/sqlServerSecurityDrop";
import { sqlServerSecurityObjectOfKind } from "@/lib/sqlserver/sqlServerSecurityProperties";
import type { ConnectionConfig, TreeNode } from "@/types/database";

const props = defineProps<{ node: TreeNode; connection: ConnectionConfig }>();
const emit = defineEmits<{ dropped: [name: string] }>();
const { t } = useI18n();

const open = ref(false);
const checking = ref(false);
const submitting = ref(false);
const error = ref("");
const findings = ref<SqlServerDropFinding[]>([]);
let serial = 0;

const kind = computed(() => props.node.sqlServerSecurityKind ?? "logins");
const object = computed(() => sqlServerSecurityObjectOfKind(kind.value));
const serverLevel = computed(() => isServerSecurityObject(object.value));
const database = computed(() => (serverLevel.value ? "master" : (props.node.database ?? "")));
const title = computed(() => t("sqlServerSecurity.drop.title", { type: t(`sqlServerSecurity.create.objects.${object.value}`) }));
const statement = computed(() => sqlServerSecurityDropStatement(kind.value, props.node.label));
const blockers = computed(() => findings.value.filter((finding) => finding.blocks));
const effects = computed(() => findings.value.filter((finding) => !finding.blocks));

async function check() {
  const request = ++serial;
  checking.value = true;
  const found = await loadSqlServerDropFindings(props.connection.id, database.value, kind.value, props.node.label);
  if (request !== serial) return;
  findings.value = found;
  checking.value = false;
}

function show() {
  error.value = "";
  findings.value = [];
  submitting.value = false;
  open.value = true;
  return check();
}

async function drop() {
  if (submitting.value || checking.value || blockers.value.length) return;
  submitting.value = true;
  error.value = "";
  try {
    const done = await executeSqlServerCreate({
      connection: props.connection,
      database: database.value,
      buildScript: () => ({ statements: [statement.value] }),
      source: title.value,
      scope: serverLevel.value ? "connection" : "database",
    });
    if (!done) return;
    open.value = false;
    emit("dropped", props.node.label);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
    // Something may have started to depend on the object since the first check.
    await check();
  } finally {
    submitting.value = false;
  }
}

function describe(finding: SqlServerDropFinding): string {
  return t(`sqlServerSecurity.drop.reasons.${finding.reason}`, { names: finding.names.join(", ") + (finding.more ? "…" : "") });
}

onBeforeUnmount(() => {
  serial++;
});

defineExpose({ show });
</script>

<template>
  <DangerConfirmDialog
    v-model:open="open"
    :title="title"
    :message="t('sqlServerSecurity.drop.message', { name: node.label })"
    :sql="statement"
    :confirm-label="t('common.delete')"
    :loading="submitting"
    :close-on-confirm="false"
    :confirm-disabled="checking || blockers.length > 0"
    initial-focus="cancel"
    @confirm="drop"
  >
    <template #options>
      <div class="mb-3 space-y-2 text-xs">
        <p v-if="checking" role="status" class="flex items-center gap-2 text-muted-foreground"><Loader2 class="h-3.5 w-3.5 animate-spin" />{{ t("sqlServerSecurity.drop.checking") }}</p>
        <div v-if="blockers.length" role="alert" class="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive" data-blockers>
          <p class="font-medium">{{ t("sqlServerSecurity.drop.blocked") }}</p>
          <ul class="mt-1 list-disc space-y-1 pl-4">
            <li v-for="finding in blockers" :key="finding.reason" class="break-words" :data-reason="finding.reason">{{ describe(finding) }}</li>
          </ul>
        </div>
        <p v-for="finding in effects" :key="finding.reason" class="break-words text-muted-foreground" :data-effect="finding.reason">{{ describe(finding) }}</p>
        <p v-if="kind === 'logins'" class="text-muted-foreground">{{ t("sqlServerSecurity.drop.loginUsers") }}</p>
        <p v-if="error" role="alert" class="max-h-24 overflow-y-auto whitespace-pre-wrap break-words text-destructive" data-error>{{ error }}</p>
      </div>
    </template>
  </DangerConfirmDialog>
</template>
