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

const role = ref("");
const roles = ref<string[]>([]);
const directGrants = ref<string[]>([]);
const privileges = ref<string[]>([]);
const loading = ref(true);
const applying = ref(false);
const loadError = ref("");
const applyError = ref("");
const mutation = ref<{ sql: string; operation: "grant" | "revoke"; identity: string }>();
const qualifiedTable = computed(() => `${quotePostgresIdentifier(props.schema)}.${quotePostgresIdentifier(props.table)}`);
const connectionIdentity = computed(() => `${props.connection.id}:${connectionConfigFingerprint(props.connection)}`);
let closed = false;
onBeforeUnmount(() => {
  closed = true;
  safetyStore.cancelScope(scopeId);
});

async function refresh() {
  loading.value = true;
  loadError.value = "";
  directGrants.value = [];
  try {
    const { connection, database, schema, table } = props;
    await connectionStore.ensureConnected(connection.id);
    if (closed) return;
    if (!roles.value.length) {
      const users = await executeQuery(connection.id, database, postgresListRolesSql(), undefined, undefined, { maxRows: 10000 });
      if (users.execution_error) throw new BackendErrorException(users.error ?? String(users.rows[0]?.[0] ?? ""));
      roles.value = usersFromPostgresRolesResult(users).map((identity) => identity.user);
    }
    if (!role.value || closed) return;
    // Explicit escape strings preserve exact names regardless of standard_conforming_strings.
    const literal = (name: string) => `E${quoteSqlString(name.replaceAll("\\", "\\\\"))}`;
    const result = await executeQuery(
      connection.id,
      database,
      `SELECT DISTINCT privilege_type FROM information_schema.table_privileges
WHERE table_schema = ${literal(schema)} AND table_name = ${literal(table)} AND grantee = ${literal(role.value)}
ORDER BY privilege_type`,
    );
    if (result.execution_error) throw new BackendErrorException(result.error ?? String(result.rows[0]?.[0] ?? ""));
    directGrants.value = result.rows.map(([privilege]) => String(privilege));
  } catch (error) {
    loadError.value = formatError(error);
  } finally {
    loading.value = false;
  }
}

watch(
  role,
  () => {
    privileges.value = [];
    applyError.value = "";
    void refresh();
  },
  { immediate: true },
);

function preview(operation: "grant" | "revoke") {
  if (!roles.value.includes(role.value) || loading.value || applying.value || loadError.value) return;
  const selected = POSTGRES_TABLE_PRIVILEGES.filter((privilege) => privileges.value.includes(privilege));
  if (!selected.length) return;
  const clause = operation === "grant" ? "TO" : "FROM";
  mutation.value = {
    operation,
    identity: connectionIdentity.value,
    sql: `${operation.toUpperCase()} ${selected.join(", ")} ON TABLE ${qualifiedTable.value} ${clause} ${quotePostgresIdentifier(role.value)};`,
  };
}

async function apply() {
  const pending = mutation.value;
  if (!pending || applying.value) return;
  if (pending.identity !== connectionIdentity.value) {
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
        if (closed || !open.value || mutation.value !== pending || pending.identity !== connectionIdentity.value) return undefined;
        return executeMulti(connection.id, database, pending.sql, undefined, undefined, { continueOnError: false });
      },
    });
    if (!results) return;
    const failed = results.find((result) => result.execution_error);
    if (failed) throw new BackendErrorException(failed.error ?? String(failed.rows[0]?.[0] ?? t("userAdmin.applyFailedUnknown")));
    mutation.value = undefined;
    privileges.value = [];
    await refresh();
  } catch (error) {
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
    <DialogContent class="sm:max-w-[520px]">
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
        <label class="grid gap-1.5 text-sm font-medium">
          {{ t("userAdmin.roleName") }}
          <select v-model="role" :disabled="loading || applying" class="h-8 w-full rounded border bg-background px-2 font-normal text-foreground">
            <option value="" disabled>{{ t("grid.postgresTablePrivilegesChooseRole") }}</option>
            <option v-for="name in roles" :key="name" :value="name">{{ name }}</option>
          </select>
        </label>

        <p v-if="loading" role="status" class="text-sm text-muted-foreground">{{ t("userAdmin.loadingGrants") }}</p>
        <div v-else-if="loadError" role="alert" class="space-y-2 text-sm text-destructive">
          <p>{{ loadError }}</p>
          <Button variant="outline" size="sm" @click="refresh">{{ t("userAdmin.retry") }}</Button>
        </div>
        <template v-else-if="role">
          <p class="text-sm text-muted-foreground">
            {{ t("grid.postgresTablePrivilegesDirect") }} <span class="font-mono text-foreground">{{ directGrants.join(", ") || "—" }}</span>
          </p>
          <fieldset :disabled="applying" class="grid grid-cols-2 gap-2 rounded border p-3 text-sm sm:grid-cols-3">
            <legend class="px-1">{{ t("userAdmin.privileges") }}</legend>
            <label v-for="privilege in POSTGRES_TABLE_PRIVILEGES" :key="privilege" class="flex items-center gap-2">
              <input v-model="privileges" type="checkbox" :value="privilege" />
              {{ privilege }}
            </label>
          </fieldset>
        </template>
        <p v-if="applyError" role="alert" class="text-sm text-destructive">{{ applyError }}</p>

        <DialogFooter>
          <Button variant="outline" :disabled="loading || applying || !!loadError || !privileges.length" @click="preview('revoke')">{{ t("userAdmin.revoke") }}</Button>
          <Button :disabled="loading || applying || !!loadError || !privileges.length" @click="preview('grant')">{{ t("userAdmin.grant") }}</Button>
        </DialogFooter>
      </template>
    </DialogContent>
  </Dialog>
</template>
