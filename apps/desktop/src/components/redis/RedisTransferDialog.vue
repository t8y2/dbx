<script setup lang="ts">
import { computed, onBeforeUnmount, watch, ref, shallowRef } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowRight, Check, Database, FileArchive, FileJson, FileSpreadsheet, FolderOpen, Loader2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useConnectionStore } from "@/stores/connectionStore";
import { redisListDatabases, type RedisDatabaseInfo } from "@/lib/backend/api";
import { quoteRedisKeyRaw } from "@/lib/redis/redisCommandPreview";
import { redisDatabaseLabel } from "@/lib/redis/redisDatabaseAlias";
import { redisCopyRevision, availableRedisCopyTarget, sameRedisEndpoint, parseRedisBackup, runRedisTransfer, TRANSFER_FILE_LIMIT, type BackupEntry, type TransferFormat, type TransferMode, type TransferSummary } from "@/lib/redis/redisTransfer";

const props = defineProps<{ connectionId: string; db: number; aliases?: Record<string, string>; mode: TransferMode; keyRaws: string[]; readOnly: boolean }>();
const emit = defineEmits<{ close: []; changed: [number[]] }>();
const { t } = useI18n();
const crossDb = props.mode === "copy" || props.mode === "move";
const formats = [
  { id: "backup", icon: FileArchive },
  { id: "json", icon: FileJson },
  { id: "csv", icon: FileSpreadsheet },
] as const;
const format = ref<TransferFormat>("backup");
const databases = shallowRef<RedisDatabaseInfo[]>([]);
const target = ref<string>();
const store = useConnectionStore();
const destinationId = ref(props.connectionId);
const connections = computed(() => store.connections.filter((conn) => conn.id === props.connectionId || availableRedisCopyTarget(store.getConfig(props.connectionId), conn, store.connectedIds, props.readOnly)));
const remote = computed(() => props.mode === "copy" && destinationId.value !== props.connectionId);
const destination = computed(() => connections.value.find((conn) => conn.id === destinationId.value));
const destinationLabel = (db: number) => redisDatabaseLabel(db, remote.value ? destination.value?.redis_database_aliases : props.aliases);
let generation = 0;
const reload = ref(0);
let listedRevision: string | undefined;
const copyRevision = () => (remote.value ? redisCopyRevision(store, props.connectionId, destinationId.value) : undefined);
const replace = ref(false);
const confirmedDestination = ref("");
const targetLabel = computed(() => confirmedDestination.value || (remote.value ? (destination.value?.name ?? "") + " · " : "") + destinationLabel(Number(target.value)));
const fileInput = ref<HTMLInputElement>();
const fileName = ref("");
const entries = shallowRef<BackupEntry[]>([]);
const error = ref("");
const loading = ref(crossDb);
const running = ref(false);
const progress = ref(0);
const summary = ref<TransferSummary>();
const controller = new AbortController();
const count = computed(() => (props.mode === "restore" ? entries.value.length : props.keyRaws.length));
const allowed = computed(() => !loading.value && !running.value && !summary.value && count.value > 0 && (!props.readOnly || props.mode === "export" || remote.value) && (!crossDb || (databases.value.some((item) => String(item.db) === target.value) && (!remote.value || !!destination.value))));
const singleKey = computed(() => (props.keyRaws.length === 1 ? quoteRedisKeyRaw(props.keyRaws[0]) : undefined));
const dbLabel = (db: number) => redisDatabaseLabel(db, props.aliases);

watch(
  [destinationId, copyRevision, () => props.db, () => props.connectionId, reload],
  async () => {
    const run = ++generation;
    if (!crossDb || running.value || summary.value) return;
    const id = destinationId.value;
    const revision = copyRevision();
    listedRevision = undefined;
    target.value = undefined;
    databases.value = [];
    error.value = "";
    replace.value = false;
    try {
      if (remote.value && !revision) {
        error.value = t("redisTransfer.unavailable");
        return;
      }
      loading.value = true;
      const list = await redisListDatabases(id);
      if (generation !== run) return;
      if (revision !== copyRevision()) {
        error.value = t("redisTransfer.unavailable");
        return;
      }
      listedRevision = revision;
      const excludeSource = !remote.value || sameRedisEndpoint(store.getConfig(props.connectionId), destination.value);
      databases.value = list.filter((item) => Number.isSafeInteger(item.db) && item.db >= 0 && (!excludeSource || item.db !== props.db));
      if (!databases.value.length) error.value = t("redisTransfer.unavailable");
    } catch (e) {
      if (generation !== run) return;
      error.value = e instanceof Error ? e.message : String(e);
    } finally {
      if (generation === run) loading.value = false;
    }
  },
  { immediate: true, flush: "sync" },
);
onBeforeUnmount(() => {
  generation++;
  controller.abort();
});

async function pickFile() {
  const input = fileInput.value;
  const file = input?.files?.[0];
  if (!file || !input) return;
  input.value = "";
  fileName.value = file.name;
  entries.value = [];
  error.value = "";
  if (file.size > TRANSFER_FILE_LIMIT) {
    error.value = t("redisTransfer.limit");
    return;
  }
  loading.value = true;
  try {
    entries.value = parseRedisBackup(await file.text());
  } catch {
    error.value = t("redisTransfer.invalid");
  } finally {
    loading.value = false;
  }
}

async function execute() {
  if (!allowed.value) return;
  const run = generation;
  const revision = listedRevision;
  const targetDb = Number(target.value);
  const dest = remote.value ? { id: destinationId.value, writable: () => run === generation && !!revision && revision === copyRevision() && !!destination.value } : undefined;
  if (dest && !dest.writable()) {
    // A reconnect can change only the non-reactive revision. Reload the list
    // and require a new database and overwrite choice, never replay a write.
    reload.value++;
    return;
  }
  if (crossDb) confirmedDestination.value = targetLabel.value;
  running.value = true;
  const { mode, connectionId, db } = props;
  const keys = [...props.keyRaws];
  const options = { connectionId, db, signal: controller.signal, progress: (n: number) => (progress.value = n) };
  try {
    if (mode === "restore") summary.value = await runRedisTransfer({ ...options, mode, entries: entries.value, replace: replace.value });
    else if (mode === "export") summary.value = await runRedisTransfer({ ...options, mode, keys, format: format.value });
    else summary.value = await runRedisTransfer({ ...options, mode, keys, destination: dest, target: targetDb, replace: replace.value });
    if (mode !== "export" && (summary.value.applied || summary.value.error)) {
      if (dest) {
        store.invalidateCompletionCache(dest.id, String(targetDb));
        void store.refreshRedisDbKeyCounts(dest.id);
      } else emit("changed", mode === "restore" ? [db] : mode === "move" ? [db, targetDb] : [targetDb]);
    }
  } finally {
    running.value = false;
  }
}
</script>

<template>
  <Dialog :open="true" @update:open="!$event && !running && emit('close')">
    <DialogContent class="sm:max-w-[476px] gap-5" :show-close-button="!running" data-redis-transfer-dialog>
      <DialogHeader>
        <DialogTitle>{{ t("redisTransfer." + mode) }}</DialogTitle>
      </DialogHeader>
      <div class="min-w-0 space-y-4 text-xs">
        <div class="flex items-center justify-between gap-3 rounded-md border bg-muted/30 px-3 py-2.5">
          <div class="flex min-w-0 items-center gap-2">
            <Database class="size-4 shrink-0 text-muted-foreground" />
            <span class="truncate font-medium" :title="dbLabel(db)">{{ dbLabel(db) }}</span>
            <template v-if="crossDb && target != null">
              <ArrowRight class="size-3.5 shrink-0 text-muted-foreground" />
              <span class="truncate font-medium text-primary">{{ targetLabel }}</span>
            </template>
          </div>
          <span class="shrink-0 tabular-nums text-muted-foreground">{{ mode === "restore" ? t("redisTransfer.target") : t("redisTransfer.selected", { count }) }}</span>
        </div>

        <p v-if="singleKey" class="truncate font-mono" :title="singleKey">{{ singleKey }}</p>
        <template v-if="summary">
          <p class="font-medium">{{ t("redisTransfer." + (summary.cancelled ? "stopped" : summary.error || summary.failed ? "incomplete" : "finished")) }}</p>
          <div class="grid grid-cols-3 divide-x rounded-md border py-3">
            <div v-for="field in ['applied', 'skipped', 'failed'] as const" :key="field" class="grid justify-items-center gap-1">
              <span class="text-lg font-semibold tabular-nums" :class="{ 'text-destructive': field === 'failed' && summary.failed }">{{ summary[field] }}</span>
              <span class="text-muted-foreground">{{ t("redisTransfer." + field) }}</span>
            </div>
          </div>
          <p v-if="summary.skipped" class="text-muted-foreground">{{ t("redisTransfer.skipHint") }}</p>
          <p v-if="mode === 'export' && !summary.applied" class="text-muted-foreground">{{ t("redisTransfer.noFile") }}</p>
          <div v-if="summary.error || summary.failed" class="max-h-40 space-y-1 overflow-auto break-all text-destructive">
            <p v-if="summary.error">{{ summary.error }}</p>
            <p v-if="summary.error && mode !== 'export'">{{ t("redisTransfer.unknown") }}</p>
            <p v-for="(item, index) in summary.details" :key="index">{{ item }}</p>
          </div>
        </template>
        <div v-else-if="running" role="status" class="space-y-2">
          <div class="flex justify-between">
            <Loader2 class="size-4 animate-spin" /><span class="tabular-nums">{{ progress }} / {{ count }}</span>
          </div>
          <div class="h-1.5 overflow-hidden rounded-full bg-muted"><div class="h-full bg-primary transition-all" :style="{ width: (progress / count) * 100 + '%' }" /></div>
        </div>
        <template v-else>
          <div v-if="crossDb" class="grid gap-2">
            <label v-if="mode === 'copy' && (connections.length > 1 || remote)" class="grid gap-1"
              >{{ t("common.connection") }}
              <select class="w-full rounded border bg-background p-2" v-model="destinationId">
                <option v-if="remote && !destination" :value="destinationId" disabled>{{ t("redisTransfer.unavailable") }}</option>
                <option v-for="conn in connections" :key="conn.id" :value="conn.id">{{ conn.name }} · {{ conn.host }}:{{ conn.port }}</option>
              </select>
            </label>
            <span class="font-medium">{{ t("redisTransfer.target") }}</span>
            <Select v-model="target" :disabled="loading || !databases.length">
              <SelectTrigger data-redis-target class="h-9 w-full text-xs" :aria-label="t('redisTransfer.target')">
                <SelectValue :placeholder="t(loading ? 'redisTransfer.loading' : 'redisTransfer.choose')" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem v-for="item in databases" :key="item.db" :value="String(item.db)" :data-target-db="item.db">{{ destinationLabel(item.db) }}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div v-if="mode === 'export'" class="grid gap-2">
            <button
              v-for="item in formats"
              :key="item.id"
              type="button"
              :data-transfer-format="item.id"
              :aria-pressed="format === item.id"
              class="flex items-center gap-3 rounded-md border px-3 py-2.5 text-left transition-colors hover:bg-accent/50"
              :class="format === item.id ? 'border-primary bg-primary/5' : 'border-border'"
              @click="format = item.id"
            >
              <component :is="item.icon" class="size-5 shrink-0" :class="format === item.id ? 'text-primary' : 'text-muted-foreground'" />
              <span class="grid flex-1 gap-1">
                <span class="font-medium">{{ item.id === "backup" ? t("redisTransfer.backup") : item.id.toUpperCase() }}</span>
                <span class="leading-5 text-muted-foreground">{{ t("redisTransfer." + item.id + "Hint") }}</span>
              </span>
              <Check v-if="format === item.id" class="size-4 shrink-0 text-primary" />
            </button>
          </div>
          <template v-if="mode === 'restore'">
            <input ref="fileInput" type="file" class="hidden" accept=".dbxredis" @change="pickFile" />
            <Button class="w-full justify-start" variant="outline" :disabled="loading" @click="fileInput?.click()">
              <FolderOpen class="size-4 shrink-0" />
              <span class="truncate">{{ fileName || t("redisTransfer.chooseFile") }}</span>
              <span v-if="count" class="ml-auto shrink-0 text-muted-foreground">{{ t("redisTransfer.entries", { count }) }}</span>
            </Button>
          </template>
          <div v-if="mode === 'copy' || mode === 'restore'" class="flex items-center justify-between">
            <span class="font-medium">{{ t("redisTransfer.conflict") }}</span>
            <div class="flex rounded-md bg-muted p-0.5">
              <button v-for="v in [false, true]" :key="String(v)" type="button" class="rounded px-3 py-1.5" :class="replace === v ? 'bg-background font-medium shadow-sm' : 'text-muted-foreground'" :aria-pressed="replace === v" @click="replace = v">
                {{ t(v ? "redisTransfer.replace" : "redisTransfer.skip") }}
              </button>
            </div>
          </div>
          <div class="space-y-1 leading-5 text-muted-foreground">
            <p>{{ t("redisTransfer." + (mode === "export" ? "fileLimit" : mode === "restore" ? "trusted" : mode + "Hint")) }}</p>
            <p v-if="remote">{{ t("redisTransfer.remoteHint") }}</p>
            <p v-if="replace" class="text-destructive">{{ t("redisTransfer.replaceHint") }}</p>
            <p v-if="error" role="alert" class="text-destructive">{{ error }}</p>
            <Button v-if="crossDb && error && !loading" variant="outline" @click="reload++">{{ t("common.refresh") }}</Button>
            <p v-if="readOnly && mode !== 'export' && !remote" class="text-destructive">{{ t("connection.readOnlyBadge") }}</p>
          </div>
        </template>
      </div>
      <DialogFooter>
        <Button v-if="summary" @click="emit('close')">{{ t("redisTransfer.done") }}</Button>
        <Button v-else-if="running" variant="outline" @click="controller.abort()">{{ t("redisTransfer.stop") }}</Button>
        <template v-else>
          <Button variant="ghost" @click="emit('close')">{{ t("redisTransfer.cancel") }}</Button>
          <Button :disabled="!allowed" :variant="mode === 'move' || replace ? 'destructive' : 'default'" data-redis-transfer-submit @click="execute">{{ t("redisTransfer." + mode + "Action") }}</Button>
        </template>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
