<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { executeMulti, executeQuery } from "@/lib/backend/api";
import { uuid } from "@/lib/common/utils";
import { useConnectionStore } from "@/stores/connectionStore";
import { useProductionSafetyStore } from "@/stores/productionSafetyStore";
import { BackendErrorException, formatError } from "@/lib/backend/errorUtils";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { POSTGRES_TABLE_PRIVILEGES, postgresListRolesSql, quotePostgresIdentifier, quoteSqlString, usersFromPostgresRolesResult } from "@/lib/database/databaseUserAdmin";
import { executeWithProductionSqlGuard } from "@/lib/database/productionExecutionGuard";
import type { ConnectionConfig } from "@/types/database";

const props = defineProps<{
  connection: ConnectionConfig;
  database: string;
  schema: string;
  table: string;
}>();
const open = defineModel<boolean>("open", { required: true });
const { t } = useI18n();
const connectionStore = useConnectionStore();
const safetyStore = useProductionSafetyStore();
const scopeId = uuid();

const selectedRoles = ref<string[]>([]);
const search = ref("");
const roles = ref<string[]>([]);
const visibleRoles = computed(() => roles.value.filter((name) => name.toLowerCase().includes(search.value.trim().toLowerCase())));
const grants = ref(new Map<string, string[]>());
const privileges = ref<string[]>([]);
const loading = ref(true);
const applying = ref(false);
const loadError = ref("");
const applyError = ref("");
const mutation = ref<{ sql: string; operation: "grant" | "revoke"; identity: string }>();
const qualifiedTable = computed(() => `${quotePostgresIdentifier(props.schema)}.${quotePostgresIdentifier(props.table)}`);
const connectionIdentity = computed(() => `${props.connection.id}:${connectionConfigFingerprint(props.connection)}`);
const target = computed(() => JSON.stringify([connectionIdentity.value, props.database, props.schema, props.table]));
let generation = 0;
let closed = false;
onBeforeUnmount(() => {
  closed = true;
  safetyStore.cancelScope(scopeId);
});

async function refresh(confirmed: string[] = []) {
  const request = ++generation;
  const stale = () => closed || request !== generation;
  loading.value = true;
  loadError.value = "";
  grants.value.clear();
  try {
    const { connection, database, schema, table } = props;
    await connectionStore.ensureConnected(connection.id);
    if (stale()) return;
    if (!roles.value.length) {
      const users = await executeQuery(connection.id, database, postgresListRolesSql(), undefined, undefined, { maxRows: 10000 });
      if (stale()) return;
      if (users.execution_error) throw new BackendErrorException(users.error ?? String(users.rows[0]?.[0] ?? ""));
      roles.value = usersFromPostgresRolesResult(users).map((identity) => identity.user);
    }
    // Explicit escape strings preserve exact names regardless of standard_conforming_strings.
    const literal = (name: string) => `E${quoteSqlString(name.replaceAll("\\", "\\\\"))}`;
    const result = await executeQuery(
      connection.id,
      database,
      `SELECT grantee, string_agg(DISTINCT privilege_type, ',' ORDER BY privilege_type) FROM information_schema.table_privileges
WHERE table_schema = ${literal(schema)} AND table_name = ${literal(table)}
GROUP BY grantee`,
      undefined,
      undefined,
      { maxRows: 10000 },
    );
    if (stale()) return;
    if (result.execution_error) throw new BackendErrorException(result.error ?? String(result.rows[0]?.[0] ?? ""));
    grants.value = new Map(result.rows.map(([name, values]) => [String(name), String(values).split(",")]));
    // 只保留本次明确提交且所有选中角色都已读回的授权，已有权限不自动进入撤权范围。
    privileges.value = confirmed.filter((privilege) => selectedRoles.value.every((name) => grants.value.get(name)?.includes(privilege)));
  } catch (error) {
    if (!stale()) loadError.value = formatError(error);
  } finally {
    if (!stale()) loading.value = false;
  }
}

watch(selectedRoles, () => {
  privileges.value = [];
  applyError.value = "";
});

watch(
  target,
  () => {
    mutation.value = undefined;
    roles.value = [];
    selectedRoles.value = [];
    search.value = "";
    void refresh();
  },
  { immediate: true },
);

function preview(operation: "grant" | "revoke") {
  if (!selectedRoles.value.length || loading.value || applying.value || loadError.value) return;
  const selected = POSTGRES_TABLE_PRIVILEGES.filter((privilege) => privileges.value.includes(privilege));
  if (!selected.length) return;
  const clause = operation === "grant" ? "TO" : "FROM";
  mutation.value = {
    operation,
    identity: target.value,
    sql: `${operation.toUpperCase()} ${selected.join(", ")} ON TABLE ${qualifiedTable.value} ${clause} ${selectedRoles.value.map(quotePostgresIdentifier).join(", ")};`,
  };
}

async function apply() {
  const pending = mutation.value;
  if (!pending || applying.value) return;
  if (pending.identity !== target.value) {
    mutation.value = undefined;
    return;
  }
  const { connection, database } = props;
  applying.value = true;
  applyError.value = "";
  try {
    const results = await executeWithProductionSqlGuard({
      connection,
      database,
      sql: pending.sql,
      source: t("production.sourceAdmin"),
      scopeId,
      execute: async () => {
        if (closed) return undefined;
        await connectionStore.ensureConnected(connection.id);
        if (closed || !open.value || mutation.value !== pending || pending.identity !== target.value) return undefined;
        return executeMulti(connection.id, database, pending.sql, undefined, undefined, { continueOnError: false });
      },
    });
    if (!results || closed || pending.identity !== target.value) return;
    const failed = results.find((result) => result.execution_error);
    if (failed) throw new BackendErrorException(failed.error ?? String(failed.rows[0]?.[0] ?? t("userAdmin.applyFailedUnknown")));
    const confirmed = pending.operation === "grant" ? privileges.value : [];
    mutation.value = undefined;
    privileges.value = [];
    await refresh(confirmed);
  } catch (error) {
    if (closed || pending.identity !== target.value) return;
    privileges.value = [];
    mutation.value = undefined;
    applyError.value = formatError(error);
    await refresh();
  } finally {
    applying.value = false;
  }
}
</script>

<template>
  <Dialog
    :open="open"
    @update:open="
      (value) => {
        if (!applying) open = value;
      }
    "
  >
    <DialogContent class="sm:max-w-[680px]">
      <DialogHeader>
        <DialogTitle>{{ t("grid.postgresTablePrivileges") }}</DialogTitle>
        <DialogDescription class="break-all">{{ connection.name }} · {{ database }} · {{ qualifiedTable }}</DialogDescription>
      </DialogHeader>

      <template v-if="mutation">
        <p class="text-sm text-muted-foreground">{{ t("grid.postgresTablePrivilegesReview") }}</p>
        <pre data-native-clipboard class="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-muted px-3 py-2 text-xs">{{ mutation.sql }}</pre>
        <DialogFooter>
          <Button variant="outline" :disabled="applying" @click="mutation = undefined">{{ t("common.cancel") }}</Button>
          <Button :variant="mutation.operation === 'revoke' ? 'destructive' : 'default'" :disabled="applying" @click="apply">{{ t(mutation.operation === "revoke" ? "userAdmin.revoke" : "userAdmin.grant") }}</Button>
        </DialogFooter>
      </template>
      <template v-else>
        <p v-if="loading" role="status" class="text-sm text-muted-foreground">{{ t("userAdmin.loadingGrants") }}</p>
        <div v-else-if="loadError" role="alert" class="space-y-2 text-sm text-destructive">
          <p>{{ loadError }}</p>
          <Button variant="outline" size="sm" @click="refresh()">{{ t("userAdmin.retry") }}</Button>
        </div>
        <div v-else class="grid min-w-0 gap-4 sm:grid-cols-2">
          <fieldset :disabled="applying" class="min-w-0 space-y-2">
            <legend class="text-sm font-medium">{{ t("userAdmin.roleName") }} · {{ selectedRoles.length }} / {{ roles.length }}</legend>
            <input v-model="search" type="search" :aria-label="t('grid.postgresTablePrivilegesChooseRole')" :placeholder="t('grid.search')" class="h-8 w-full rounded border bg-background px-2 text-sm" />
            <div class="max-h-56 overflow-auto rounded border p-1">
              <label v-for="name in visibleRoles" :key="name" class="flex items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted">
                <input v-model="selectedRoles" type="checkbox" :value="name" />
                <span class="break-all">{{ name }}</span>
              </label>
            </div>
          </fieldset>
          <div class="min-w-0 space-y-3">
            <fieldset :disabled="applying || !selectedRoles.length" class="grid grid-cols-2 gap-2 rounded border p-3 text-sm">
              <legend class="px-1">{{ t("userAdmin.privileges") }}</legend>
              <label v-for="privilege in POSTGRES_TABLE_PRIVILEGES" :key="privilege" class="flex items-center gap-2">
                <input v-model="privileges" type="checkbox" :value="privilege" />
                {{ privilege }}
              </label>
            </fieldset>
            <p class="text-xs font-medium text-muted-foreground">{{ t("grid.postgresTablePrivilegesDirect") }}</p>
            <div class="max-h-32 space-y-1 overflow-auto text-xs">
              <p v-if="!selectedRoles.length" class="text-muted-foreground">{{ t("grid.postgresTablePrivilegesChooseRole") }}</p>
              <p v-for="name in selectedRoles" :key="name" class="break-all">
                <span class="font-medium">{{ name }}</span> · <span class="font-mono">{{ grants.get(name)?.join(", ") || "—" }}</span>
              </p>
            </div>
          </div>
        </div>
        <p v-if="applyError" role="alert" class="text-sm text-destructive">{{ applyError }}</p>

        <DialogFooter>
          <Button variant="outline" :disabled="loading || applying || !!loadError || !privileges.length" @click="preview('revoke')">{{ t("userAdmin.revoke") }}</Button>
          <Button :disabled="loading || applying || !!loadError || !privileges.length" @click="preview('grant')">{{ t("userAdmin.grant") }}</Button>
        </DialogFooter>
      </template>
    </DialogContent>
  </Dialog>
</template>
