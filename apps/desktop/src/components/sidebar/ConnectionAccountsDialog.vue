<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { directAccountEndpoint } from "@/lib/connection/directAccountProfiles";
import { resolveDefaultDatabase } from "@/lib/database/defaultDatabase";
import { productionContextForDatabase } from "@/lib/database/productionSafety";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import type { ConnectionConfig } from "@/types/database";

const props = defineProps<{ connectionId: string }>();
const emit = defineEmits<{ close: []; failed: [id: string, error: unknown] }>();
const { t } = useI18n();
const store = useConnectionStore();
const queries = useQueryStore();
const pending = ref("");
const changed = ref(false);
const endpoint = directAccountEndpoint(store.getConfig(props.connectionId));
const group = store.groupIdForConnection(props.connectionId);
const source = computed(() => store.getConfig(props.connectionId));
const profiles = computed(() => {
  if (!endpoint || directAccountEndpoint(source.value) !== endpoint || store.groupIdForConnection(props.connectionId) !== group) return [];
  return store.connections.filter((item) => directAccountEndpoint(item) === endpoint && store.groupIdForConnection(item.id) === group);
});
let closed = false;
onBeforeUnmount(() => {
  closed = true;
});

function close() {
  closed = true;
  emit("close");
}

function configure(id?: string) {
  if (pending.value || !profiles.value.some((item) => item.id === (id ?? props.connectionId))) return;
  close();
  if (id) store.startEditing(id);
  else store.startCreatingAccountProfile(props.connectionId);
}

async function openQuery(profile: ConnectionConfig) {
  if (pending.value || !profiles.value.includes(profile)) return;
  // 正常的密码提示可能更新保存选项。等待期间只接受原账号、目标库和模式。
  const { id, name, username, database, default_schema: schema, read_only } = profile;
  const production = productionContextForDatabase(profile, resolveDefaultDatabase(profile, [])).active;
  pending.value = id;
  changed.value = false;
  try {
    await store.ensureConnected(id, { activate: false });
    if (closed) return;
    const current = profiles.value.find((item) => item.id === id);
    if (!current || current.name !== name || current.username !== username || current.database !== database || current.default_schema !== schema || current.read_only !== read_only || productionContextForDatabase(current, resolveDefaultDatabase(current, [])).active !== production) {
      changed.value = true;
      return;
    }
    // 不改写已有标签的身份，也不从其他账号或服务器的第一项猜测默认库。
    queries.createTab(id, resolveDefaultDatabase(current, []), undefined, "query", schema, "", undefined, { forceNew: true });
    store.activeConnectionId = id;
    close();
  } catch (error) {
    if (!closed) emit("failed", id, error);
  } finally {
    pending.value = "";
  }
}
</script>

<template>
  <Dialog :open="true" @update:open="!$event && close()">
    <DialogContent class="sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle>{{ t("contextMenu.accountProfiles") }} · {{ source?.host }}:{{ source?.port }}</DialogTitle>
        <DialogDescription>{{ t("contextMenu.accountProfilesHint") }}</DialogDescription>
      </DialogHeader>
      <p v-if="changed || !profiles.length" role="alert" class="text-sm text-destructive">{{ t("contextMenu.accountProfilesChanged") }}</p>
      <div class="max-h-[55vh] divide-y overflow-y-auto">
        <div v-for="item in profiles" :key="item.id" class="flex flex-wrap items-center gap-2 py-3">
          <div class="min-w-40 flex-1 break-all text-sm">
            <div class="font-semibold">
              {{ item.name }}
              <span v-if="productionContextForDatabase(item, resolveDefaultDatabase(item, [])).active" class="text-xs text-destructive">{{ t("production.title") }}</span>
              <span v-if="item.read_only" class="ml-1 text-xs text-muted-foreground">{{ t("connection.readOnly") }}</span>
            </div>
            <div class="text-muted-foreground">{{ item.username }} · {{ t("connection.defaultDatabase") }} {{ resolveDefaultDatabase(item, []) || "—" }}</div>
          </div>
          <Button size="sm" variant="outline" :disabled="!!pending" @click="configure(item.id)">{{ t("contextMenu.editConnection") }}</Button>
          <Button size="sm" :disabled="!!pending" @click="openQuery(item)">{{ pending === item.id ? t("common.loading") : t("contextMenu.newQuery") }}</Button>
        </div>
      </div>
      <DialogFooter>
        <Button variant="outline" @click="close">{{ t("common.close") }}</Button>
        <Button :disabled="!!pending || !profiles.length" @click="configure()">{{ t("contextMenu.newAccountProfile") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
