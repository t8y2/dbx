<script setup lang="ts">
import { formatError } from "@/lib/backend/errorUtils";
import { ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import type { NamespaceRef, NamespaceInfo, NamespaceConfig } from "@/types/mq";
import { mqListNamespaces, mqCreateNamespace, mqDeleteNamespace } from "@/lib/backend/api";
import { useMqMutationGuard } from "@/composables/useMqMutationGuard";
import DangerConfirmDialog from "@/components/editor/DangerConfirmDialog.vue";

interface Props {
  connectionId: string;
  tenant?: string;
  supportsNamespaces: boolean;
  supportsPermissions?: boolean;
  readOnly?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  supportsPermissions: true,
});
const emit = defineEmits<{
  namespaceSelected: [namespace: string];
  namespaceRolesSelected: [namespace: string];
}>();

const { t } = useI18n();
const { confirmMqWrite } = useMqMutationGuard(() => props.connectionId);

const namespaces = ref<NamespaceInfo[]>([]);
const loading = ref(false);
const error = ref<string>();
const showCreateDialog = ref(false);
const selectedNamespace = ref<string>();
const deleteTarget = ref<NamespaceInfo>();
const showDeleteDialog = ref(false);
const deleting = ref(false);

const formData = ref({
  namespace: "",
});

async function guardWritable(operation: string): Promise<boolean> {
  if (props.readOnly) {
    error.value = t("mqNamespaces.readOnly");
    return false;
  }
  return confirmMqWrite(operation);
}

async function loadNamespaces() {
  if (!props.tenant) {
    namespaces.value = [];
    return;
  }
  loading.value = true;
  error.value = undefined;
  try {
    namespaces.value = await mqListNamespaces(props.connectionId, props.tenant);
  } catch (e: unknown) {
    error.value = formatError(e);
  } finally {
    loading.value = false;
  }
}

function openCreateDialog() {
  if (props.readOnly) {
    error.value = t("mqNamespaces.readOnly");
    return;
  }
  formData.value = {
    namespace: "",
  };
  showCreateDialog.value = true;
}

async function handleCreate() {
  if (!(await guardWritable(t("mqNamespaces.create")))) return;
  if (!formData.value.namespace.trim() || !props.tenant) {
    error.value = t("mqNamespaces.namespaceNameRequired");
    return;
  }
  loading.value = true;
  error.value = undefined;
  try {
    const ns: NamespaceRef = {
      tenant: props.tenant,
      namespace: formData.value.namespace,
    };
    const config: NamespaceConfig = {};
    await mqCreateNamespace(props.connectionId, ns, config);
    showCreateDialog.value = false;
    await loadNamespaces();
  } catch (e: unknown) {
    error.value = formatError(e);
  } finally {
    loading.value = false;
  }
}

function handleDelete(ns: NamespaceInfo) {
  if (props.readOnly) {
    error.value = t("mqNamespaces.readOnly");
    return;
  }
  deleteTarget.value = ns;
  showDeleteDialog.value = true;
}

async function confirmDelete() {
  if (!(await guardWritable(t("mqNamespaces.delete")))) return;
  const ns = deleteTarget.value;
  if (!ns || !props.tenant) return;
  deleting.value = true;
  error.value = undefined;
  try {
    const nsRef: NamespaceRef = {
      tenant: props.tenant,
      namespace: ns.namespace,
    };
    await mqDeleteNamespace(props.connectionId, nsRef, false);
    if (selectedNamespace.value === ns.namespace) {
      selectedNamespace.value = undefined;
    }
    showDeleteDialog.value = false;
    await loadNamespaces();
  } catch (e: unknown) {
    error.value = formatError(e);
  } finally {
    deleting.value = false;
  }
}

function selectNamespace(ns: NamespaceInfo) {
  selectedNamespace.value = ns.namespace;
  emit("namespaceSelected", ns.namespace);
}

function editNamespaceRoles(ns: NamespaceInfo) {
  selectedNamespace.value = ns.namespace;
  emit("namespaceRolesSelected", ns.namespace);
}

watch(
  () => props.tenant,
  () => {
    selectedNamespace.value = undefined;
    loadNamespaces();
  },
  { immediate: true },
);
</script>

<template>
  <div class="namespaces-panel">
    <div class="panel-toolbar">
      <h3>{{ t("mqNamespaces.title") }}</h3>
      <button @click="openCreateDialog" :disabled="loading || readOnly || !tenant" class="btn-primary">+ {{ t("mqNamespaces.createNamespace") }}</button>
    </div>

    <div v-if="!supportsNamespaces" class="panel-placeholder">{{ t("mqNamespaces.notSupported") }}</div>

    <div v-else-if="!tenant" class="panel-placeholder">{{ t("mqNamespaces.selectTenantFirst") }}</div>

    <div v-else-if="error" class="panel-error">{{ error }}</div>

    <div v-else-if="loading && !namespaces.length" class="panel-loading">{{ t("mqNamespaces.loading") }}</div>

    <div v-else class="namespaces-table">
      <table>
        <thead>
          <tr>
            <th>{{ t("mqNamespaces.name") }}</th>
            <th>{{ t("mqNamespaces.tenant") }}</th>
            <th v-if="supportsPermissions">{{ t("mqNamespaces.adminRoles") }}</th>
            <th>{{ t("mqNamespaces.actions") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="ns in namespaces" :key="ns.namespace" :class="{ selected: selectedNamespace === ns.namespace }" @click="selectNamespace(ns)">
            <td class="namespace-name">{{ ns.namespace }}</td>
            <td>{{ ns.tenant }}</td>
            <td v-if="supportsPermissions">
              <span v-if="ns.adminRoles.length" class="tag-list">
                <span v-for="role in ns.adminRoles" :key="role" class="tag">{{ role }}</span>
              </span>
              <span v-else class="text-muted">{{ t("mqNamespaces.none") }}</span>
            </td>
            <td class="actions">
              <button v-if="supportsPermissions" @click.stop="editNamespaceRoles(ns)" class="btn-sm">{{ t("mqNamespaces.editRoles") }}</button>
              <button @click.stop="handleDelete(ns)" :disabled="readOnly" class="btn-sm btn-danger">{{ t("mqNamespaces.delete") }}</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- Create Dialog -->
    <div v-if="showCreateDialog" class="dialog-overlay" @click="showCreateDialog = false">
      <div class="dialog" @click.stop>
        <div class="dialog-header">
          <h3>{{ t("mqNamespaces.createDialogTitle") }}</h3>
          <button @click="showCreateDialog = false" class="btn-close">×</button>
        </div>
        <div class="dialog-body">
          <div class="form-group">
            <label>{{ t("mqNamespaces.tenant") }}</label>
            <input type="text" :value="tenant" disabled />
          </div>
          <div class="form-group">
            <label>{{ t("mqNamespaces.namespaceName") }}</label>
            <input v-model="formData.namespace" type="text" :placeholder="t('mqNamespaces.namespaceNamePlaceholder')" :disabled="readOnly" />
          </div>
          <div v-if="error" class="form-error">{{ error }}</div>
        </div>
        <div class="dialog-footer">
          <button @click="showCreateDialog = false" class="btn-secondary">{{ t("mqNamespaces.cancel") }}</button>
          <button @click="handleCreate" :disabled="loading || readOnly" class="btn-primary">{{ t("mqNamespaces.create") }}</button>
        </div>
      </div>
    </div>

    <!-- Delete Confirm Dialog -->
    <DangerConfirmDialog v-model:open="showDeleteDialog" :title="t('mqNamespaces.delete')" :message="t('mqNamespaces.confirmDelete', { name: deleteTarget?.namespace ?? '' })" :confirm-label="t('mqNamespaces.delete')" :loading="deleting" :close-on-confirm="false" @confirm="confirmDelete" />
  </div>
</template>

<style scoped>
@import "./shared/mqPanel.css";

.namespaces-panel {
  height: 100%;
  display: flex;
  flex-direction: column;
}

.panel-toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 12px 16px;
  border-bottom: 1px solid var(--color-border);
}

.panel-toolbar h3 {
  margin: 0;
  font-size: calc(16px * var(--dbx-text-scale, 1));
  font-weight: 600;
}

.panel-placeholder,
.panel-error,
.panel-loading {
  padding: 24px;
  text-align: center;
  color: var(--color-text-secondary);
}

.panel-error {
  color: var(--color-error);
}

.namespaces-table {
  flex: 1;
  overflow: auto;
}

table {
  width: 100%;
  border-collapse: collapse;
}

thead {
  position: sticky;
  top: 0;
  background: var(--color-background-secondary);
  z-index: 1;
}

th {
  padding: 10px 12px;
  text-align: left;
  font-weight: 600;
  font-size: calc(13px * var(--dbx-text-scale, 1));
  color: var(--color-text-secondary);
  border-bottom: 1px solid var(--color-border);
}

tbody tr {
  cursor: pointer;
  transition: background 0.2s;
}

tbody tr:hover {
  background: var(--color-hover);
}

tbody tr.selected {
  background: var(--color-primary-alpha);
}

td {
  padding: 10px 12px;
  border-bottom: 1px solid var(--color-border-light);
}

.namespace-name {
  font-weight: 500;
}

.text-muted {
  color: var(--color-text-tertiary);
  font-style: italic;
}

.actions {
  display: flex;
  gap: 8px;
}

button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.tag-list {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 8px;
}

.tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  background: var(--color-primary-alpha);
  color: var(--color-primary);
  border-radius: var(--dbx-radius-fixed-4);
  font-size: calc(12px * var(--dbx-text-scale, 1));
}

.tag-remove {
  border: none;
  background: none;
  color: inherit;
  cursor: pointer;
  padding: 0;
  font-size: calc(14px * var(--dbx-text-scale, 1));
  line-height: 1;
}

/* Dialog styles */
.dialog-overlay {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
}

.dialog {
  background: var(--color-background);
  border-radius: var(--dbx-radius-fixed-6);
  width: 90%;
  max-width: 500px;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
}

.dialog-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 16px 20px;
  border-bottom: 1px solid var(--color-border);
}

.dialog-header h3 {
  margin: 0;
  font-size: calc(18px * var(--dbx-text-scale, 1));
}

.dialog-body {
  padding: 20px;
  max-height: 60vh;
  overflow-y: auto;
}

.form-group {
  margin-bottom: 16px;
}

.form-group label {
  display: block;
  margin-bottom: 6px;
  font-weight: 500;
  font-size: calc(13px * var(--dbx-text-scale, 1));
}

.form-group input[type="text"],
.form-group input[type="number"] {
  width: 100%;
  padding: 8px 12px;
  border: 1px solid var(--color-border);
  border-radius: var(--dbx-radius-fixed-4);
  font-size: calc(14px * var(--dbx-text-scale, 1));
  box-sizing: border-box;
}

.form-group input:disabled {
  background: var(--color-background-secondary);
  color: var(--color-text-secondary);
}

.input-with-button {
  display: flex;
  gap: 8px;
}

.input-with-button input {
  flex: 1;
}

.form-hint {
  margin-top: 4px;
  font-size: calc(12px * var(--dbx-text-scale, 1));
  color: var(--color-text-tertiary);
}

.form-error {
  margin-top: 12px;
  padding: 8px 12px;
  background: var(--color-error-bg);
  color: var(--color-error);
  border-radius: var(--dbx-radius-fixed-4);
  font-size: calc(13px * var(--dbx-text-scale, 1));
}

.dialog-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 16px 20px;
  border-top: 1px solid var(--color-border);
}
</style>
