<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import * as api from "@/lib/backend/api";
import { executeWithProductionSqlGuard } from "@/lib/database/productionExecutionGuard";
import { alterOracleDatabaseLinkSql, createOracleDatabaseLinkSql, createOceanBaseDatabaseLinkSql, dropOracleDatabaseLinkSql, redactOracleDatabaseLinkError, testOracleDatabaseLinkSql, type OracleDatabaseLink, type OracleDatabaseLinkScope } from "@/lib/database/oracleDatabaseLinks";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
const props = defineProps<{ open: boolean; connectionId: string; database: string; name?: string; owner?: string; scope?: OracleDatabaseLinkScope; createScopes?: OracleDatabaseLinkScope[]; intent?: "list" | "create" }>();
const emit = defineEmits<{ "update:open": [boolean]; changed: [scope: OracleDatabaseLinkScope | undefined] }>();
const { t } = useI18n();
const store = useConnectionStore();
const oceanbase = computed(() => effectiveDatabaseTypeForConnection(store.getConfig(props.connectionId)) === "oceanbase-oracle");
const tenant = ref("");
const protocol = ref<"OB" | "OCI">("OB");
const cluster = ref("");
const links = ref<OracleDatabaseLink[]>([]);
const sessionUser = ref("");
const selected = ref<OracleDatabaseLink>();
const search = ref("");
const busy = ref(false);
const message = ref("");
const error = ref("");
const mode = ref<"create" | "alter" | "drop" | "">("");
const linkName = ref("");
const username = ref("");
const password = ref("");
const host = ref("");
const publicLink = ref(false);
const createTarget = ref("");
const creationScope = computed(() => (props.createScopes ? props.createScopes.find((scope) => JSON.stringify(scope) === createTarget.value) : props.scope));
watch(
  () => (creationScope.value ? JSON.stringify(creationScope.value) : undefined),
  () => {
    ++revision;
    publicLink.value = creationScope.value?.kind === "public";
    error.value = "";
  },
  { flush: "sync" },
);
const filtered = computed(() => links.value.filter((link) => `${link.name} ${link.owner} ${link.username} ${link.host}`.toLowerCase().includes(search.value.toLowerCase())));
const selectedIsShadowed = computed(() => !oceanbase.value && selected.value?.owner === "PUBLIC" && (selected.value.shadowedBySessionPrivate === true || links.value.some((link) => link.owner === sessionUser.value && link.name === selected.value?.name)));
function privateLinkReadOnly(link: OracleDatabaseLink): boolean {
  return !oceanbase.value && link.owner !== "PUBLIC" && link.owner !== sessionUser.value;
}
const selectedIsReadOnly = computed(() => !!selected.value && privateLinkReadOnly(selected.value));
let revision = 0;
let saveGeneration = 0;
let pendingCreate = false;
let loadedIdentity: ReturnType<typeof connectionTarget> | undefined;

function connectionTarget(connectionId: string, database: string) {
  const config = store.getConfig(connectionId);
  return { fingerprint: config ? connectionConfigFingerprint(config) : "", generation: store.metadataGenerationFor(connectionId, database), connectionRevision: store.connectionStateRevision(connectionId) };
}

function targetStillCurrent(connectionId: string, database: string, expected: NonNullable<typeof loadedIdentity>) {
  const now = connectionTarget(connectionId, database);
  return now.fingerprint === expected.fingerprint && now.generation === expected.generation && now.connectionRevision === expected.connectionRevision && !store.isConnectionClosedByUser(connectionId);
}

async function readSessionUser(connectionId: string, database: string) {
  const dual = oceanbase.value ? "DUAL" : "SYS.DUAL";
  const identity = await api.executeQuery(connectionId, database, `SELECT SYS_CONTEXT('USERENV', 'SESSION_USER') FROM ${dual}`, undefined, undefined, { maxRows: 1, timeoutSecs: 15 });
  const owner = identity.rows[0]?.[0];
  return typeof owner === "string" ? owner : "";
}
onBeforeUnmount(() => {
  ++revision;
});
watch(
  () => [props.open, props.connectionId, props.database, props.name, props.owner, props.scope?.kind, props.scope?.kind === "schema" ? props.scope.schema : undefined, props.intent],
  () => {
    ++revision;
    ++saveGeneration;
    createTarget.value = "";
    mode.value = "";
    pendingCreate = props.intent === "create";
    password.value = "";
    selected.value = undefined;
    links.value = [];
    sessionUser.value = "";
    loadedIdentity = undefined;
    busy.value = false;
    error.value = "";
    message.value = "";
    if (props.open) void reload();
  },
  { immediate: true, flush: "sync" },
);
async function reload() {
  if (!props.open) return;
  const connectionId = props.connectionId,
    database = props.database;
  const requested = ++revision;
  const initialTarget = connectionTarget(connectionId, database);
  const wasConnected = store.connectedIds.has(connectionId);
  loadedIdentity = undefined;
  busy.value = true;
  error.value = "";
  try {
    const result = props.createScopes ? [] : await (props.scope ? store.listOracleDatabaseLinks(connectionId, database, props.scope) : store.listOracleDatabaseLinks(connectionId, database));
    if (requested !== revision) return;
    const target = connectionTarget(connectionId, database);
    if (!target.fingerprint || target.fingerprint !== initialTarget.fingerprint || (wasConnected && (target.generation !== initialTarget.generation || target.connectionRevision !== initialTarget.connectionRevision))) {
      throw new Error("Database link target changed");
    }
    const owner = await readSessionUser(connectionId, database);
    if (requested !== revision) return;
    if (!owner || !targetStillCurrent(connectionId, database, target)) throw new Error("Database link target changed");
    loadedIdentity = target;
    sessionUser.value = owner;
    links.value = result;
    selected.value = result.find((link) => link.name === (selected.value?.name || props.name) && link.owner === (selected.value?.owner || props.owner));
  } catch (e) {
    if (requested === revision) error.value = String(e);
  } finally {
    if (requested === revision) {
      busy.value = false;
      if (pendingCreate && !error.value && sessionUser.value) {
        pendingCreate = false;
        begin("create");
      }
    }
  }
}
function begin(next: "create" | "alter" | "drop") {
  if (busy.value || !sessionUser.value || !props.open || (next === "alter" && oceanbase.value)) return;
  if (next === "create" && creationScope.value?.kind === "schema" && creationScope.value.schema !== sessionUser.value) {
    error.value = t("databaseLinks.privateSchemaUnavailable");
    return;
  }
  if (next !== "create" && (!selected.value || privateLinkReadOnly(selected.value) || (next === "drop" && selected.value.canDrop === false))) return;
  mode.value = next;
  password.value = "";
  error.value = "";
  message.value = "";
  if (next === "create") {
    linkName.value = "";
    username.value = "";
    host.value = "";
    publicLink.value = creationScope.value?.kind === "public";
    tenant.value = "";
    protocol.value = "OB";
    cluster.value = "";
  }
}
async function execute(sql: string, target?: OracleDatabaseLink, testLink = false) {
  const matchingConnection = loadedIdentity;
  if (!matchingConnection || !sessionUser.value) throw new Error("Unable to determine the Oracle session user");
  const connectionId = props.connectionId,
    database = props.database,
    scope = props.scope,
    schema = sessionUser.value,
    requested = revision,
    operation = mode.value,
    owner = target?.owner,
    name = target?.name;
  return executeWithProductionSqlGuard({
    connection: store.getConfig(connectionId),
    database,
    sql,
    source: t("tree.databaseLinks"),
    execute: async () => {
      const isCurrent = () => requested === revision && props.open && mode.value === operation && targetStillCurrent(connectionId, database, matchingConnection) && (!target || (selected.value?.owner === owner && selected.value?.name === name && !privateLinkReadOnly(target)));
      if (!isCurrent()) throw new Error("Database link target changed");
      const actualOwner = await readSessionUser(connectionId, database);
      if (!isCurrent() || actualOwner !== schema) throw new Error("Database link target changed");
      if (target) {
        const readScope: OracleDatabaseLinkScope = scope ?? (oceanbase.value ? { kind: "tenant" } : owner === "PUBLIC" ? { kind: "public" } : { kind: "schema", schema });
        const fresh = await store.listOracleDatabaseLinks(connectionId, database, readScope);
        if (!isCurrent()) throw new Error("Database link target changed");
        const matches = fresh.filter((row) => row.owner === owner && row.name === name);
        const link = matches[0];
        if (matches.length !== 1 || !link?.created || link.created !== target.created || link.username !== target.username || link.host !== target.host || (operation === "drop" && link.canDrop === false)) throw new Error("Database link target changed");
        if (testLink && !oceanbase.value && owner === "PUBLIC") {
          if (link.shadowedBySessionPrivate === true) throw new Error(t("databaseLinks.shadowed"));
          if (link.shadowedBySessionPrivate !== false) throw new Error("Database link target changed");
        }
      }
      return api.executeQuery(connectionId, database, sql, schema, undefined, { maxRows: 1, timeoutSecs: 15 });
    },
  });
}
async function save() {
  if (busy.value || !props.open || !sessionUser.value) return;
  if (mode.value === "create" && props.createScopes && !creationScope.value) return;
  if (mode.value === "create" && creationScope.value?.kind === "schema" && creationScope.value.schema !== sessionUser.value) {
    error.value = t("databaseLinks.privateSchemaUnavailable");
    return;
  }
  if (mode.value !== "create" && (!selected.value || privateLinkReadOnly(selected.value) || (mode.value === "drop" && selected.value.canDrop === false) || (mode.value === "alter" && oceanbase.value))) return;
  const requested = revision,
    secret = password.value,
    scope = mode.value === "create" ? creationScope.value : props.scope,
    saving = ++saveGeneration;
  busy.value = true;
  error.value = "";
  try {
    const sql =
      mode.value === "create"
        ? oceanbase.value
          ? createOceanBaseDatabaseLinkSql({ name: linkName.value.trim(), username: username.value.trim(), password: password.value, host: host.value, public: publicLink.value, tenant: tenant.value, protocol: protocol.value, cluster: protocol.value === "OB" ? cluster.value : undefined })
          : createOracleDatabaseLinkSql({ name: linkName.value.trim(), username: username.value.trim(), password: password.value, host: host.value, public: publicLink.value })
        : mode.value === "alter" && selected.value && !oceanbase.value
          ? alterOracleDatabaseLinkSql(selected.value, password.value)
          : mode.value === "drop" && selected.value
            ? dropOracleDatabaseLinkSql(selected.value, oceanbase.value ? "oceanbase-oracle" : "oracle")
            : "";
    if (!sql) return;
    const result = await execute(sql, mode.value === "create" ? undefined : selected.value);
    if (requested !== revision || result === undefined) return;
    mode.value = "";
    password.value = "";
    message.value = t("databaseLinks.saved");
    emit("changed", scope);
    await reload();
  } catch (e) {
    if (requested === revision) error.value = redactOracleDatabaseLinkError(e, secret);
  } finally {
    if (saving === saveGeneration) busy.value = false;
  }
}
async function test() {
  if (!selected.value || busy.value || selectedIsShadowed.value || selectedIsReadOnly.value || !props.open) return;
  const requested = revision;
  busy.value = true;
  error.value = "";
  message.value = "";
  try {
    const result = await execute(testOracleDatabaseLinkSql(selected.value, oceanbase.value ? "oceanbase-oracle" : "oracle"), selected.value, true);
    if (requested !== revision || result === undefined) return;
    message.value = t("databaseLinks.testSuccess");
  } catch (e) {
    if (requested === revision) error.value = String(e);
  } finally {
    if (requested === revision) busy.value = false;
  }
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent class="sm:max-w-4xl max-h-[85vh] overflow-y-auto">
      <DialogHeader
        ><DialogTitle>{{ t("tree.databaseLinks") }}</DialogTitle></DialogHeader
      >
      <div v-if="!createScopes" class="flex gap-2">
        <Input v-model="search" :placeholder="t('databaseLinks.search')" :aria-label="t('databaseLinks.search')" />
        <Button variant="outline" :disabled="busy" @click="reload">{{ t("common.refresh") }}</Button>
        <Button :disabled="busy" @click="begin('create')">{{ t("databaseLinks.create") }}</Button>
      </div>
      <div v-if="!createScopes" class="max-h-64 overflow-auto border rounded-md">
        <table class="w-full text-sm text-left">
          <thead class="sticky top-0 bg-muted">
            <tr>
              <th class="p-2">{{ t("databaseLinks.name") }}</th>
              <th class="p-2">{{ t("databaseLinks.owner") }}</th>
              <th class="p-2">{{ t("databaseLinks.username") }}</th>
              <th class="p-2">{{ t("databaseLinks.host") }}</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="link in filtered"
              :key="`${link.owner}:${link.name}`"
              class="cursor-pointer hover:bg-muted/60"
              :class="selected === link ? 'bg-muted' : ''"
              @click="
                selected = link;
                mode = '';
                password = '';
              "
            >
              <td class="p-2">
                <button class="text-left" @click="selected = link">{{ link.name }}</button>
              </td>
              <td class="p-2">{{ link.owner }}</td>
              <td class="p-2">{{ link.username || "—" }}</td>
              <td class="p-2 break-all">{{ link.host }}</td>
            </tr>
          </tbody>
        </table>
        <p v-if="!busy && !error && !filtered.length" class="p-4 text-sm text-muted-foreground">{{ t("databaseLinks.empty") }}</p>
      </div>
      <template v-if="selected && !mode">
        <p class="text-sm break-all">{{ selected.name }} · {{ selected.owner }} · {{ selected.created }}</p>
        <p v-if="selectedIsShadowed" class="text-sm text-muted-foreground">{{ t("databaseLinks.shadowed") }}</p>
        <p v-if="selectedIsReadOnly" class="text-sm text-muted-foreground">{{ t("databaseLinks.foreignPrivateReadOnly") }}</p>
        <p v-if="oceanbase && selected.permissionUnknown" class="text-sm text-muted-foreground">{{ t("databaseLinks.permissionUnknown") }}</p>
        <p v-if="oceanbase" class="text-sm text-muted-foreground">{{ t("databaseLinks.oceanbaseRecreateHint") }}</p>
        <div class="flex gap-2">
          <Button variant="outline" :disabled="busy || selectedIsShadowed || selectedIsReadOnly" @click="test">{{ t("databaseLinks.test") }}</Button
          ><Button v-if="!oceanbase" variant="outline" :disabled="busy || !selected.username || selectedIsReadOnly" @click="begin('alter')">{{ t("databaseLinks.alter") }}</Button
          ><Button variant="destructive" :disabled="busy || selected.canDrop === false || selectedIsReadOnly" @click="begin('drop')">{{ t("common.delete") }}</Button>
        </div>
      </template>
      <form v-if="mode" class="space-y-3 border-t pt-3" @submit.prevent="save">
        <template v-if="mode === 'create'">
          <label v-if="createScopes" class="block text-sm">
            {{ t("databaseLinks.owner") }}
            <select v-model="createTarget" class="h-9 w-full rounded-md border bg-background px-2" :aria-label="t('databaseLinks.owner')" :disabled="busy" required>
              <option value="" disabled>—</option>
              <option v-for="target in createScopes" :key="JSON.stringify(target)" :value="JSON.stringify(target)">{{ target.kind === "schema" ? target.schema : "PUBLIC" }}</option>
            </select>
          </label>
          <label class="block text-sm">{{ t("databaseLinks.name") }}<Input v-model="linkName" required autocomplete="off" /></label>
          <label class="block text-sm">{{ t("databaseLinks.username") }}<Input v-model="username" required autocomplete="off" /></label>
          <label class="block text-sm">{{ t("databaseLinks.host") }}<Input v-model="host" required :placeholder="oceanbase ? 'host:2881 or host:1521/service' : '//host:1521/service'" autocomplete="off" /></label>
          <template v-if="oceanbase">
            <label class="block text-sm"
              >{{ t("databaseLinks.remoteProtocol")
              }}<select v-model="protocol" class="w-full rounded-md border p-2">
                <option value="OB">OceanBase (OB)</option>
                <option value="OCI">Oracle (OCI)</option>
              </select></label
            >
            <label v-if="protocol === 'OB'" class="block text-sm">{{ t("databaseLinks.remoteTenant") }}<Input v-model="tenant" required autocomplete="off" /></label>
            <label v-if="protocol === 'OB'" class="block text-sm">{{ t("databaseLinks.remoteCluster") }}<Input v-model="cluster" autocomplete="off" /></label>
          </template>
          <label v-if="!scope && !createScopes" class="flex items-center gap-2 text-sm"><input v-model="publicLink" type="checkbox" />{{ t(oceanbase ? "databaseLinks.oceanbasePublic" : "databaseLinks.public") }}</label>
        </template>
        <p v-if="mode === 'alter'" class="text-sm">{{ t("databaseLinks.alterHint", { name: selected?.name }) }}</p>
        <label v-if="mode !== 'drop'" class="block text-sm">{{ t("databaseLinks.password") }}<Input v-model="password" type="password" required autocomplete="new-password" /></label>
        <p v-else class="text-sm">{{ t("databaseLinks.dropConfirm", { name: selected?.name, owner: selected?.owner }) }}</p>
        <div class="flex justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            :disabled="busy"
            @click="
              mode = '';
              password = '';
            "
            >{{ t("common.cancel") }}</Button
          ><Button type="submit" :disabled="busy || (mode === 'create' && !!createScopes && !creationScope)" :variant="mode === 'drop' ? 'destructive' : 'default'">{{ t(mode === "drop" ? "common.delete" : "common.save") }}</Button>
        </div>
      </form>
      <p v-if="busy" role="status" class="text-sm text-muted-foreground">{{ t("common.loading") }}</p>
      <p v-if="error" role="alert" class="text-sm text-destructive whitespace-pre-wrap break-all">{{ error }}</p>
      <p v-if="message" role="status" class="text-sm">{{ message }}</p>
    </DialogContent>
  </Dialog>
</template>
