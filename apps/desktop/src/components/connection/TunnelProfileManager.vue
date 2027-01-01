<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import PasswordInput from "@/components/ui/PasswordInput.vue";
import PasswordTextarea from "@/components/ui/PasswordTextarea.vue";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Loader2, Plus, Trash2, FolderOpen, RefreshCw } from "@lucide/vue";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { useToast } from "@/composables/useToast";
import { useConnectionStore } from "@/stores/connectionStore";
import { loadStartupSshForwardIds, setStartupSshForward, startupSshForwardPort } from "@/lib/connection/sshStartupForwarding";
import { useTunnelProfileStore } from "@/stores/tunnelProfileStore";
import { createTunnelProfile, createTunnelProfileTestGuard, tunnelProfileSummary, type TunnelProfileType } from "@/lib/connection/tunnelProfiles";
import { applySshConfigHostAliasPrefill as prefillSshConfigHostAlias } from "@/lib/connection/sshConfigHosts";
import { applySshAuthMethod, applySshKeySource, resolveSshKeySource, type SshKeySource } from "@/lib/connection/sshAuthMethod";
import { stripInvisibleCharactersFromLayer } from "@/lib/connection/credentialSanitizer";
import * as api from "@/lib/backend/api";
import type { SshAgentIdentity, SshConfigHostEntry, TunnelProfile } from "@/types/database";
import { translateBackendError } from "@/i18n/backend-errors";

const { t } = useI18n();
const { toast } = useToast();
const store = useTunnelProfileStore();

const connectionStore = useConnectionStore();
const startupForwardIds = ref(new Set<string>());
const startupForwardReady = ref(false);
const startupForwardSaving = ref(false);
const startupForwardError = ref("");
const startupForwardConnections = computed(() => {
  if (!isTauriRuntime()) return [];
  return connectionStore.connections.flatMap((connection) => {
    const port = startupSshForwardPort(connection);
    return port === undefined ? [] : [{ id: connection.id, name: connection.name, port }];
  });
});

if (isTauriRuntime()) {
  void loadStartupSshForwardIds()
    .then((ids) => {
      startupForwardIds.value = new Set(ids);
      startupForwardReady.value = true;
    })
    .catch((error) => {
      startupForwardError.value = translateBackendError(t, error);
    });
}

async function updateStartupForward(connectionId: string, event: Event) {
  const input = event.currentTarget as HTMLInputElement;
  startupForwardSaving.value = true;
  startupForwardError.value = "";
  try {
    await setStartupSshForward(connectionId, input.checked);
    if (input.checked) startupForwardIds.value.add(connectionId);
    else startupForwardIds.value.delete(connectionId);
  } catch (error) {
    input.checked = startupForwardIds.value.has(connectionId);
    startupForwardError.value = translateBackendError(t, error);
  } finally {
    startupForwardSaving.value = false;
  }
}

const draft = ref<TunnelProfile[]>([]);
const selectedId = ref<string | null>(null);
const isSaving = ref(false);
const hasInitializedDraft = ref(false);
const isTesting = ref(false);
const testResult = ref<{ ok: boolean; message: string } | null>(null);
const testGuard = createTunnelProfileTestGuard();
const sshConfigHosts = ref<SshConfigHostEntry[]>([]);
const sshKeySourceOverrides = ref<Record<string, SshKeySource>>({});

function cloneProfiles(profiles: TunnelProfile[]): TunnelProfile[] {
  return JSON.parse(JSON.stringify(profiles)) as TunnelProfile[];
}

function resetDraft() {
  draft.value = cloneProfiles(store.profiles);
  sshKeySourceOverrides.value = {};
  if (!draft.value.some((profile) => profile.id === selectedId.value)) {
    selectedId.value = draft.value[0]?.id || null;
  }
}

const isDirty = computed(() => JSON.stringify(draft.value) !== JSON.stringify(store.profiles));

void store.init();
watch(
  () => store.isLoaded,
  (loaded) => {
    // A remounted settings panel starts with an empty draft even when Pinia
    // already contains profiles, so the initial empty state is not a user edit.
    if (loaded && (!hasInitializedDraft.value || !isDirty.value)) {
      resetDraft();
      hasInitializedDraft.value = true;
    }
  },
  { immediate: true },
);

const selected = computed(() => draft.value.find((profile) => profile.id === selectedId.value) || null);
const selectedSsh = computed(() => (selected.value?.type === "ssh" ? selected.value : null));
const selectedSshKeySource = computed<SshKeySource>(() => resolveSshKeySource(selectedSsh.value, sshKeySourceOverrides.value));
const selectedProxy = computed(() => (selected.value?.type === "proxy" ? selected.value : null));
const selectedHttp = computed(() => (selected.value?.type === "http_tunnel" ? selected.value : null));
const sshConfigHostAliases = computed(() => sshConfigHosts.value.map((entry) => entry.alias));

async function loadSshConfigHosts() {
  try {
    sshConfigHosts.value = await api.listSshConfigHosts();
  } catch {
    sshConfigHosts.value = [];
  }
}

function updateSelectedSshHost(value: string | number) {
  if (!selectedSsh.value) return;
  selectedSsh.value.host = String(value);
  prefillSshConfigHostAlias(selectedSsh.value, sshConfigHosts.value);
  if (selectedSshKeySource.value === "inline") {
    selectedSsh.value.key_path = "";
  }
}

void loadSshConfigHosts();

const SSH_AGENT_ALL_IDENTITIES = "__all__";
const sshAgentIdentities = ref<SshAgentIdentity[]>([]);
const sshAgentIdentitiesLoading = ref(false);
const sshAgentIdentitiesError = ref("");
let sshAgentIdentitiesTimer: ReturnType<typeof setTimeout> | undefined;
let sshAgentIdentitiesRequest = 0;

const sshAgentIdentityOptions = computed(() => {
  const fingerprint = selectedSsh.value?.ssh_agent_key_fingerprint || "";
  if (!fingerprint || sshAgentIdentities.value.some((identity) => identity.fingerprint === fingerprint)) {
    return sshAgentIdentities.value;
  }
  return [{ fingerprint, algorithm: "", comment: "" }, ...sshAgentIdentities.value];
});

function sshAgentIdentityLabel(identity: SshAgentIdentity) {
  if (!identity.comment) return identity.fingerprint;
  return identity.algorithm ? `${identity.comment} (${identity.algorithm})` : identity.comment;
}

function updateSelectedSshAgentKeyFingerprint(value: unknown) {
  if (!selectedSsh.value) return;
  const fingerprint = String(value);
  selectedSsh.value.ssh_agent_key_fingerprint = fingerprint === SSH_AGENT_ALL_IDENTITIES ? "" : fingerprint;
}

async function loadSshAgentIdentities(sshAgentSockPath: string) {
  const request = ++sshAgentIdentitiesRequest;
  sshAgentIdentitiesLoading.value = true;
  sshAgentIdentitiesError.value = "";
  try {
    const identities = await api.listSshAgentIdentities(sshAgentSockPath);
    if (request === sshAgentIdentitiesRequest) sshAgentIdentities.value = identities;
  } catch (cause) {
    if (request === sshAgentIdentitiesRequest) {
      sshAgentIdentitiesError.value = t("connection.sshAgentKeyLoadFailed", { error: cause instanceof Error ? cause.message : String(cause) });
    }
  } finally {
    if (request === sshAgentIdentitiesRequest) sshAgentIdentitiesLoading.value = false;
  }
}

watch(
  () => (selectedSsh.value?.auth_method === "agent" ? selectedSsh.value.ssh_agent_sock_path || "" : null),
  (sshAgentSockPath) => {
    if (sshAgentSockPath === null) return;
    clearTimeout(sshAgentIdentitiesTimer);
    sshAgentIdentitiesTimer = setTimeout(() => void loadSshAgentIdentities(sshAgentSockPath), 400);
  },
  { immediate: true },
);

function invalidateProfileTest() {
  testGuard.invalidate();
  isTesting.value = false;
  testResult.value = null;
}

// Profile tests are asynchronous, so any selection or configuration change
// must invalidate the request before it can publish a stale result.
watch(
  [selectedId, selectedSsh, selectedProxy],
  () => {
    invalidateProfileTest();
  },
  { deep: true },
);

function profileTypeLabel(profile: TunnelProfile): string {
  if (profile.type === "proxy") return "Proxy";
  if (profile.type === "http_tunnel") return t("connection.httpTunnel");
  return "SSH";
}

function profileDisplayName(profile: TunnelProfile): string {
  return profile.name?.trim() || tunnelProfileSummary(profile) || t("settings.tunnelsUnnamedProfile");
}

function addProfile(type: TunnelProfileType) {
  const profile = createTunnelProfile(type);
  draft.value = [...draft.value, profile];
  selectedId.value = profile.id;
}

function clearSshKeySourceOverride(id: string) {
  if (!(id in sshKeySourceOverrides.value)) return;
  const next = { ...sshKeySourceOverrides.value };
  delete next[id];
  sshKeySourceOverrides.value = next;
}

function removeSelected() {
  const current = selected.value;
  if (!current) return;
  clearSshKeySourceOverride(current.id);
  draft.value = draft.value.filter((profile) => profile.id !== current.id);
  selectedId.value = draft.value[0]?.id || null;
}

// Shared with the connection editor so both SSH entry points keep one single
// auth-method <-> credential mapping (see sshAuthMethod.ts).
function updateSshAuthMethod(value: unknown) {
  const profile = selectedSsh.value;
  if (!profile) return;
  applySshAuthMethod(profile, value);
  if (profile.auth_method !== "key" && profile.auth_method !== "key+password") {
    clearSshKeySourceOverride(profile.id);
  }
}

function updateSshKeySource(source: SshKeySource) {
  const profile = selectedSsh.value;
  if (!profile || selectedSshKeySource.value === source) return;
  sshKeySourceOverrides.value = { ...sshKeySourceOverrides.value, [profile.id]: applySshKeySource(profile, source) };
}

function clearSelectedSshPrivateKey() {
  const profile = selectedSsh.value;
  if (!profile) return;
  profile.private_key = "";
  sshKeySourceOverrides.value = { ...sshKeySourceOverrides.value, [profile.id]: "inline" };
}

function updateProxyType(value: unknown) {
  const profile = selectedProxy.value;
  if (!profile) return;
  profile.proxy_type = value === "http" ? "http" : "socks5";
}

function updateHttpTunnelProtocol(value: unknown) {
  const profile = selectedHttp.value;
  if (!profile) return;
  const protocol = String(value);
  profile.protocol = protocol === "navicat_mysql" || protocol === "sqlyog_mysql" ? protocol : "dbx_tcp";
  // Both MySQL-compatible PHP tunnels carry the account in every request instead of a token.
  if (profile.protocol !== "dbx_tcp") profile.token = "";
  const defaultScript = profile.protocol === "navicat_mysql" ? "ntunnel_mysql.php" : profile.protocol === "sqlyog_mysql" ? "SQLyogTunnel.php" : "";
  if (defaultScript && profile.url.trim()) {
    try {
      const url = new URL(profile.url.trim());
      if (url.pathname.endsWith("/")) {
        url.pathname += defaultScript;
        profile.url = url.toString();
      } else {
        profile.url = url.toString();
      }
    } catch {
      // Keep invalid input unchanged so save/connect validation can report it.
    }
  }
}

async function browseSshKeyPath(target?: { key_path?: string } | null) {
  if (isTauriRuntime()) {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({
      title: "Select SSH Private Key",
      multiple: false,
    });
    if (selected && typeof selected === "string" && target) {
      target.key_path = selected;
    }
  }
}

async function save() {
  if (isSaving.value) return;
  invalidateProfileTest();
  isSaving.value = true;
  try {
    // Pasted credentials may carry invisible characters that trim() keeps (#9043).
    const sanitized = cloneProfiles(draft.value);
    sanitized.forEach(stripInvisibleCharactersFromLayer);
    await store.saveProfiles(sanitized);
    toast(t("settings.tunnelsSaved"));
  } catch (error) {
    toast(t("settings.tunnelsSaveFailed", { message: translateBackendError(t, error) }), 5000);
  } finally {
    isSaving.value = false;
  }
}

async function testSelected() {
  const profile = selectedSsh.value || selectedProxy.value;
  if (!profile || isTesting.value) return;
  const profileSnapshot = cloneProfiles([profile])[0];
  const requestId = testGuard.start(profileSnapshot);
  isTesting.value = true;
  testResult.value = null;
  try {
    const message = await store.testProfile(profileSnapshot);
    if (!testGuard.isCurrent(requestId, profile)) return;
    testResult.value = { ok: true, message: message ? t("settings.tunnelsTestSuccess") + ": " + message : t("settings.tunnelsTestSuccess") };
  } catch (error) {
    if (!testGuard.isCurrent(requestId, profile)) return;
    testResult.value = { ok: false, message: t("settings.tunnelsTestFailed", { message: translateBackendError(t, error) }) };
  } finally {
    if (testGuard.isCurrent(requestId, selectedSsh.value || selectedProxy.value)) isTesting.value = false;
  }
}
</script>

<template>
  <div class="flex flex-col gap-4">
    <p class="text-xs text-muted-foreground">{{ t("settings.tunnelsDescription") }}</p>

    <section v-if="startupForwardConnections.length" class="space-y-2 rounded-md border px-3 py-2" aria-labelledby="startup-ssh-forwarding-title">
      <h3 id="startup-ssh-forwarding-title" class="text-sm font-medium">{{ t("settings.sshStartupForwarding") }}</h3>
      <p class="text-xs text-muted-foreground">{{ t("settings.sshStartupForwardingDescription") }}</p>
      <div class="max-h-44 space-y-1 overflow-y-auto">
        <label v-for="connection in startupForwardConnections" :key="connection.id" class="flex min-w-0 items-center gap-2 rounded py-1 text-xs">
          <input type="checkbox" :checked="startupForwardIds.has(connection.id)" :disabled="!startupForwardReady || startupForwardSaving" @change="updateStartupForward(connection.id, $event)" />
          <span class="min-w-0 flex-1 truncate" :title="connection.name">{{ connection.name }}</span>
          <span class="shrink-0 tabular-nums text-muted-foreground">{{ connection.port }}</span>
        </label>
      </div>
      <p v-if="startupForwardError" role="alert" class="text-xs text-destructive">{{ startupForwardError }}</p>
    </section>

    <div class="grid min-w-0 gap-2">
      <p v-if="!draft.length" class="rounded-md border border-dashed px-3 py-4 text-center text-xs text-muted-foreground">
        {{ t("settings.tunnelsEmpty") }}
      </p>
      <button
        v-for="profile in draft"
        :key="profile.id"
        type="button"
        class="flex min-h-10 items-center gap-2 rounded-md border px-3 text-left text-xs transition-colors"
        :class="profile.id === selectedId ? 'tunnel-profile-option--selected border-primary bg-primary/5' : 'hover:bg-muted/50'"
        @click="selectedId = profile.id"
      >
        <span class="shrink-0 rounded border bg-muted/40 px-1.5 py-0.5 text-[10px] uppercase text-muted-foreground">{{ profileTypeLabel(profile) }}</span>
        <span class="min-w-0 flex-1 truncate">{{ profileDisplayName(profile) }}</span>
        <span class="min-w-0 truncate text-muted-foreground">{{ tunnelProfileSummary(profile) }}</span>
      </button>
    </div>

    <div class="flex flex-wrap items-center gap-2">
      <Button type="button" variant="outline" size="sm" @click="addProfile('ssh')">
        <Plus class="mr-1.5 h-3.5 w-3.5" />
        {{ t("settings.tunnelsAddSsh") }}
      </Button>
      <Button type="button" variant="outline" size="sm" @click="addProfile('proxy')">
        <Plus class="mr-1.5 h-3.5 w-3.5" />
        {{ t("settings.tunnelsAddProxy") }}
      </Button>
      <Button type="button" variant="outline" size="sm" @click="addProfile('http_tunnel')">
        <Plus class="mr-1.5 h-3.5 w-3.5" />
        {{ t("settings.tunnelsAddHttp") }}
      </Button>
      <Button v-if="selected" type="button" variant="outline" size="sm" @click="removeSelected">
        <Trash2 class="mr-1.5 h-3.5 w-3.5" />
        {{ t("settings.tunnelsDelete") }}
      </Button>
    </div>

    <template v-if="selected">
      <div class="grid grid-cols-4 items-center gap-4">
        <Label class="text-xs">{{ t("settings.tunnelsProfileName") }}</Label>
        <Input v-model="selected.name" class="col-span-3" :placeholder="t('settings.tunnelsProfileNamePlaceholder')" />
      </div>

      <template v-if="selectedSsh">
        <div class="grid grid-cols-4 items-center gap-4">
          <Label class="text-xs">{{ t("connection.sshHost") }}</Label>
          <Input :model-value="selectedSsh.host" class="col-span-2" list="tunnel-profile-ssh-config-host-aliases" :placeholder="t('connection.sshHostPlaceholder')" @update:model-value="updateSelectedSshHost" />
          <datalist id="tunnel-profile-ssh-config-host-aliases">
            <option v-for="alias in sshConfigHostAliases" :key="alias" :value="alias" />
          </datalist>
          <Input v-model.number="selectedSsh.port" type="number" min="1" max="65535" class="col-span-1" />
        </div>
        <div class="grid grid-cols-4 items-center gap-4">
          <Label class="text-xs">{{ t("connection.sshUser") }}</Label>
          <Input v-model="selectedSsh.user" class="col-span-3" placeholder="root" />
        </div>
        <div class="grid min-w-0 grid-cols-4 items-center gap-4">
          <Label class="text-xs">{{ t("connection.sshAuthMethod") }}</Label>
          <div class="col-span-3 min-w-0">
            <Select :model-value="selectedSsh.auth_method || 'password'" @update:model-value="updateSshAuthMethod">
              <SelectTrigger class="h-9 w-full min-w-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="password">{{ t("connection.sshAuthMethodPassword") }}</SelectItem>
                <SelectItem value="key">{{ t("connection.sshAuthMethodKey") }}</SelectItem>
                <SelectItem value="key+password">{{ t("connection.sshAuthMethodKeyPassword") }}</SelectItem>
                <SelectItem value="agent">{{ t("connection.sshUseAgent") }}</SelectItem>
                <SelectItem value="none">{{ t("connection.sshAuthMethodNone") }}</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
        <div v-if="!selectedSsh.auth_method || selectedSsh.auth_method === 'password' || selectedSsh.auth_method === 'key+password'" class="grid grid-cols-4 items-center gap-4">
          <Label class="text-xs">{{ t("connection.sshPassword") }}</Label>
          <PasswordInput v-model="selectedSsh.password" class="col-span-3" :placeholder="t('connection.sshPasswordPlaceholder')" />
        </div>
        <div v-if="selectedSsh.auth_method === 'key' || selectedSsh.auth_method === 'key+password'" class="grid grid-cols-4 items-center gap-4">
          <Label class="text-xs">{{ t("connection.sshKeySource") }}</Label>
          <div class="col-span-3 grid h-8 grid-cols-2 overflow-hidden rounded-md border border-input bg-muted/30 p-0.5">
            <button
              type="button"
              data-ssh-key-source="file"
              class="h-7 rounded-sm px-3 text-xs transition-colors"
              :class="selectedSshKeySource === 'file' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
              :aria-pressed="selectedSshKeySource === 'file'"
              @click="updateSshKeySource('file')"
            >
              {{ t("connection.sshKeySourceFile") }}
            </button>
            <button
              type="button"
              data-ssh-key-source="inline"
              class="h-7 rounded-sm px-3 text-xs transition-colors"
              :class="selectedSshKeySource === 'inline' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
              :aria-pressed="selectedSshKeySource === 'inline'"
              @click="updateSshKeySource('inline')"
            >
              {{ t("connection.sshKeySourceInline") }}
            </button>
          </div>
        </div>
        <div v-if="(selectedSsh.auth_method === 'key' || selectedSsh.auth_method === 'key+password') && selectedSshKeySource === 'file'" class="grid grid-cols-4 items-center gap-4">
          <Label class="text-xs">{{ t("connection.sshKeyPath") }}</Label>
          <div class="col-span-3 flex items-center gap-1">
            <Input v-model="selectedSsh.key_path" class="flex-1" placeholder="~/.ssh/id_rsa" />
            <Tooltip v-if="isTauriRuntime()">
              <TooltipTrigger as-child>
                <Button variant="outline" size="icon" class="h-9 w-9 shrink-0" @click="browseSshKeyPath(selectedSsh)">
                  <FolderOpen class="h-4 w-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{{ t("connection.sshKeyPathBrowse") }}</TooltipContent>
            </Tooltip>
          </div>
        </div>
        <div v-if="(selectedSsh.auth_method === 'key' || selectedSsh.auth_method === 'key+password') && selectedSshKeySource === 'inline'" class="grid grid-cols-4 items-start gap-4">
          <Label class="pt-2 text-xs">{{ t("connection.sshPrivateKey") }}</Label>
          <div class="col-span-3 space-y-1.5">
            <PasswordTextarea v-model="selectedSsh.private_key" class="w-full" textarea-class="min-h-28 font-mono text-xs leading-relaxed" :placeholder="t('connection.sshPrivateKeyPlaceholder')" :saved-placeholder="t('connection.sshPrivateKeySavedPlaceholder')" />
            <div class="flex items-start justify-between gap-2">
              <p class="text-xs text-muted-foreground">{{ t("connection.sshPrivateKeyHint") }}</p>
              <button v-if="selectedSsh.private_key" type="button" data-ssh-private-key-clear class="shrink-0 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline" @click="clearSelectedSshPrivateKey">
                {{ t("connection.sshPrivateKeyClear") }}
              </button>
            </div>
          </div>
        </div>
        <div v-if="selectedSsh.auth_method === 'key' || selectedSsh.auth_method === 'key+password'" class="grid grid-cols-4 items-center gap-4">
          <Label class="text-xs">{{ t("connection.sshKeyPassphrase") }}</Label>
          <PasswordInput v-model="selectedSsh.key_passphrase" class="col-span-3" :placeholder="t('connection.sshKeyPassphrasePlaceholder')" />
        </div>
        <div v-if="selectedSsh.auth_method === 'none'" class="grid grid-cols-4 items-center gap-4">
          <span />
          <p class="col-span-3 text-xs text-muted-foreground">{{ t("connection.sshAuthMethodNoneHint") }}</p>
        </div>
        <div v-if="selectedSsh.auth_method === 'agent'" class="grid grid-cols-4 items-center gap-4">
          <Label class="text-xs">{{ t("connection.sshAgentSockPath") }}</Label>
          <Input v-model="selectedSsh.ssh_agent_sock_path" class="col-span-3" :placeholder="t('connection.sshAgentSockPathPlaceholder')" />
        </div>
        <div v-if="selectedSsh.auth_method === 'agent'" class="grid grid-cols-4 items-center gap-4">
          <Label class="text-xs">{{ t("connection.sshAgentKey") }}</Label>
          <div class="col-span-3 flex min-w-0 items-center gap-1">
            <div class="min-w-0 flex-1">
              <Select :model-value="selectedSsh.ssh_agent_key_fingerprint || SSH_AGENT_ALL_IDENTITIES" @update:model-value="updateSelectedSshAgentKeyFingerprint">
                <SelectTrigger class="h-9 w-full min-w-0">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem :value="SSH_AGENT_ALL_IDENTITIES">{{ t("connection.sshAgentKeyAll") }}</SelectItem>
                  <SelectItem v-for="identity in sshAgentIdentityOptions" :key="identity.fingerprint" :value="identity.fingerprint" :title="identity.fingerprint">
                    {{ sshAgentIdentityLabel(identity) }}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
            <Button variant="outline" size="icon" class="h-9 w-9 shrink-0" :title="t('connection.sshAgentKeyRefresh')" :disabled="sshAgentIdentitiesLoading" @click="loadSshAgentIdentities(selectedSsh.ssh_agent_sock_path || '')">
              <Loader2 v-if="sshAgentIdentitiesLoading" class="h-4 w-4 animate-spin" />
              <RefreshCw v-else class="h-4 w-4" />
            </Button>
          </div>
        </div>
        <div v-if="selectedSsh.auth_method === 'agent'" class="grid grid-cols-4 items-start gap-4">
          <span />
          <div class="col-span-3 text-xs text-muted-foreground">
            <p>{{ t("connection.sshAgentKeyHint") }}</p>
            <p v-if="sshAgentIdentitiesError" class="mt-1">{{ sshAgentIdentitiesError }}</p>
          </div>
        </div>
        <div class="grid grid-cols-4 items-center gap-4">
          <span />
          <label class="col-span-3 flex cursor-pointer items-center gap-2">
            <input v-model="selectedSsh.expose_lan" type="checkbox" class="mr-0" />
            <span class="text-xs text-muted-foreground">{{ t("connection.sshExposeLan") }}</span>
          </label>
        </div>
        <div class="grid grid-cols-4 items-center gap-4">
          <Label class="text-xs">{{ t("connection.sshConnectTimeout") }}</Label>
          <Input v-model.number="selectedSsh.connect_timeout_secs" type="number" min="1" max="300" step="1" class="col-span-3" />
        </div>
      </template>

      <template v-else-if="selectedProxy">
        <div class="grid min-w-0 grid-cols-4 items-center gap-4">
          <Label class="text-xs">{{ t("connection.proxyType") }}</Label>
          <div class="col-span-3 min-w-0">
            <Select :model-value="selectedProxy.proxy_type || 'socks5'" @update:model-value="updateProxyType">
              <SelectTrigger class="h-9 w-full min-w-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="socks5">SOCKS5</SelectItem>
                <SelectItem value="http">HTTP CONNECT</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
        <div class="grid grid-cols-4 items-center gap-4">
          <Label class="text-xs">{{ t("connection.proxyHost") }}</Label>
          <Input v-model="selectedProxy.host" class="col-span-2" placeholder="127.0.0.1" />
          <Input v-model.number="selectedProxy.port" type="number" class="col-span-1" />
        </div>
        <div class="grid grid-cols-4 items-center gap-4">
          <Label class="text-xs">{{ t("connection.proxyUsername") }}</Label>
          <Input v-model="selectedProxy.username" class="col-span-3" :placeholder="t('connection.proxyUsernamePlaceholder')" />
        </div>
        <div class="grid grid-cols-4 items-center gap-4">
          <Label class="text-xs">{{ t("connection.proxyPassword") }}</Label>
          <PasswordInput v-model="selectedProxy.password" class="col-span-3" :placeholder="t('connection.proxyPasswordPlaceholder')" />
        </div>
        <div class="grid grid-cols-4 items-center gap-4">
          <Label class="text-xs">{{ t("connection.proxyTestTarget") }}</Label>
          <Input v-model="selectedProxy.test_target" class="col-span-3" :placeholder="t('connection.proxyTestTargetPlaceholder')" />
        </div>
      </template>

      <template v-else-if="selectedHttp">
        <div class="grid min-w-0 grid-cols-4 items-center gap-4">
          <Label class="text-xs">{{ t("connection.httpTunnelProtocol") }}</Label>
          <div class="col-span-3 min-w-0">
            <Select :model-value="selectedHttp!.protocol" @update:model-value="updateHttpTunnelProtocol">
              <SelectTrigger class="w-full min-w-0"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="dbx_tcp">{{ t("connection.httpTunnelProtocolDbx") }}</SelectItem>
                <SelectItem value="navicat_mysql">{{ t("connection.httpTunnelProtocolNavicat") }}</SelectItem>
                <SelectItem value="sqlyog_mysql">{{ t("connection.httpTunnelProtocolSqlyog") }}</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
        <div class="grid min-w-0 grid-cols-4 items-center gap-4">
          <Label class="text-xs">{{ t("connection.httpTunnelUrl") }}</Label>
          <div class="col-span-3 min-w-0">
            <Input v-model="selectedHttp!.url" class="w-full min-w-0" :placeholder="selectedHttp!.protocol === 'navicat_mysql' ? 'https://example.com/ntunnel_mysql.php' : selectedHttp!.protocol === 'sqlyog_mysql' ? 'https://example.com/SQLyogTunnel.php' : 'https://dbx.example.com/dbx_tunnel.php'" />
          </div>
        </div>
        <div v-if="selectedHttp!.protocol === 'navicat_mysql'" class="col-span-4 min-w-0 text-xs text-muted-foreground">
          {{ t("connection.httpTunnelNavicatHint") }}
        </div>
        <div v-if="selectedHttp!.protocol === 'sqlyog_mysql'" class="col-span-4 min-w-0 text-xs text-muted-foreground">
          {{ t("connection.httpTunnelSqlyogHint") }}
        </div>
        <div v-if="selectedHttp!.protocol === 'navicat_mysql'" class="col-span-4 min-w-0 text-xs">
          <a class="text-primary underline underline-offset-2" href="https://help.navicat.com/hc/en-us/articles/218283457-Where-can-I-get-the-HTTP-tunnel-script-file" target="_blank" rel="noopener noreferrer">{{ t("connection.httpTunnelNavicatScriptHelp") }}</a>
        </div>
        <div v-if="selectedHttp!.protocol === 'dbx_tcp'" class="grid min-w-0 grid-cols-4 items-center gap-4">
          <Label class="text-xs">{{ t("connection.httpTunnelToken") }}</Label>
          <div class="col-span-3 min-w-0">
            <PasswordInput v-model="selectedHttp!.token" class="w-full min-w-0" :placeholder="t('connection.httpTunnelTokenPlaceholder')" />
          </div>
        </div>
        <div class="grid min-w-0 grid-cols-4 items-center gap-4">
          <Label class="text-xs">{{ t("connection.httpTunnelConnectTimeout") }}</Label>
          <div class="col-span-3 min-w-0">
            <Input v-model.number="selectedHttp!.connect_timeout_secs" type="number" min="1" max="300" step="1" class="w-full min-w-0" />
          </div>
        </div>
      </template>
    </template>

    <div class="flex flex-wrap items-center gap-2">
      <Button type="button" size="sm" :disabled="!isDirty || isSaving" @click="save">
        <Loader2 v-if="isSaving" class="mr-1.5 h-3.5 w-3.5 animate-spin" />
        {{ t("settings.tunnelsSave") }}
      </Button>
      <Button type="button" variant="outline" size="sm" :disabled="!isDirty || isSaving" @click="resetDraft">
        {{ t("settings.tunnelsReset") }}
      </Button>
      <Button v-if="selectedSsh || selectedProxy" type="button" variant="outline" size="sm" :disabled="isTesting || isSaving || (!selectedSsh?.host?.trim() && !selectedProxy?.host?.trim())" @click="testSelected">
        <Loader2 v-if="isTesting" class="mr-1.5 h-3.5 w-3.5 animate-spin" />
        {{ isTesting ? t("settings.tunnelsTesting") : t("settings.tunnelsTest") }}
      </Button>
      <p v-if="isDirty" class="text-xs text-muted-foreground">{{ t("settings.tunnelsUnsavedHint") }}</p>
    </div>

    <p v-if="testResult" class="text-xs" :class="testResult.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-500'">
      {{ testResult.message }}
    </p>
  </div>
</template>

<style>
html.dbx-legacy-webview .tunnel-profile-option--selected {
  color: var(--foreground) !important;
  border-color: var(--ring) !important;
  background-color: var(--muted) !important;
  box-shadow: inset 0 0 0 1px var(--border);
}

html.dbx-legacy-webview .tunnel-profile-option--selected:hover {
  background-color: var(--accent) !important;
}

html.dbx-legacy-webview .tunnel-profile-option--selected .text-muted-foreground {
  color: var(--muted-foreground) !important;
}
</style>
