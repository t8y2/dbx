<script setup lang="ts">
import DdlStorageToggle from "@/components/objects/DdlStorageToggle.vue";
import type { DdlTextPreferences } from "@/lib/sql/ddlTextPreferences";
import OracleViewRenamePreview from "@/components/objects/OracleViewRenamePreview.vue";
import OracleRoutineRenamePreview from "@/components/objects/OracleRoutineRenamePreview.vue";
import OracleTableRenamePreview from "@/components/objects/OracleTableRenamePreview.vue";
import OraclePackageSaveAsDialog from "@/components/objects/OraclePackageSaveAsDialog.vue";
import { structurePreviewDdlPreferences, structurePreviewDdlStorageType } from "./sidebarTreeDialogState";
import { computed, toRefs, watch } from "vue";
import { AlertTriangle, Check, Loader2, Clipboard, Plus, Trash2, Upload, X } from "@lucide/vue";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { SidebarMongoIndexManagerDialog } from "./sidebarAsyncDialogs";

const props = defineProps<{ controller: Record<string, any> }>();
const emit = defineEmits<{ closed: [] }>();

// #16698: the preview body and these switches now share one local source, so flipping
// a switch re-renders this preview without rewriting the editor defaults every other
// DDL surface reads.
const previewDdlPreferences = structurePreviewDdlPreferences;
function updatePreviewDdlPreferences(preferences: DdlTextPreferences) {
  structurePreviewDdlPreferences.value = preferences;
}
const {
  node,
  t,
  highlight,
  showDeleteConfirm,
  connectionDeleteConfirmMessage,
  confirmDelete,
  connectionDeleteMenuLabel,
  showMoveToNewGroupDialog,
  moveToNewGroupName,
  confirmMoveToNewGroup,
  showDeleteGroupConfirm,
  deleteConnectionsWithGroup,
  connectionGroupDeleteConfirmMessage,
  connectionGroupDeleteMenuLabel,
  deletingConnectionGroups,
  confirmDeleteGroup,
  showRenameObjectDialog,
  renameObjectName,
  renameObjectDialogTitle,
  renameObjectPreviewSql,
  renameObjectError,
  renameObjectWarning,
  confirmRenameObject,
  viewRenamePlan,
  viewRenameDrafts,
  routineRenamePlan,
  routineRenameDrafts,
  tableRenamePlan,
  tableRenameDrafts,
  packageSaveAsOpen,
  packageSaveAsTarget,
  packageSaveAsName,
  packageSaveAsPlan,
  packageSaveAsDrafts,
  packageSaveAsLoading,
  packageSaveAsValidating,
  packageSaveAsExecuting,
  packageSaveAsError,
  packageSaveAsDiagnostic,
  confirmPackageSaveAs,
  editPackageSaveAsDraft,
  validatePackageSaveAsDrafts,
  viewRenameLoading,
  viewRenameValidating,
  viewRenameExecuting,
  isOracleViewRename,
  isOracleRoutineRename,
  isOracleTableRename,
  editSidebarViewRenameDraft,
  editSidebarRoutineRenameDraft,
  editSidebarTableRenameDraft,
  validateSidebarViewRenameDrafts,
  validateSidebarRoutineRenameDrafts,
  validateSidebarTableRenameDrafts,
  refreshRenameObjectPreviewSql,
  showStructurePreviewDialog,
  structurePreviewTitle,
  isLoadingStructurePreview,
  structurePreviewError,
  structurePreviewSql,
  copyStructurePreview,
  saveStructurePreview,
  showStructureDocCopyDialog,
  structureDocCopyTitle,
  structureDocCopyText,
  selectTextareaContent,
  copyStructureDocText,
  showDuplicateDialog,
  duplicateTableName,
  confirmDuplicateStructure,
  showPasteDialog,
  pasteTableEntries,
  pasteTableMode,
  pasteTableFromClipboard,
  pasteTableDataCopySupported,
  confirmPasteTable,
  showCreateDatabaseDialog,
  createDatabaseName,
  createDatabaseCharset,
  createDatabaseCharsetOptions,
  createDatabaseCharsetLoading,
  normalizeCreateDatabaseCharset,
  createDatabaseCollation,
  sqlServerCollation,
  createDatabaseCollationOptionsForCharset,
  createDatabaseCollationsByCharset,
  createDatabaseUsers,
  createDatabaseSelectedUsers,
  createDatabaseUsersLoading,
  createDatabaseUserKey,
  createDatabaseUserLabel,
  createDatabaseUserSelected,
  toggleCreateDatabaseUser,
  showCreateDatabasePreviewDialog,
  createDatabasePreviewSql,
  createDatabaseAuthorizationResults,
  createDatabaseAuthorizationApplying,
  applyCreateDatabaseAuthorizationPlan,
  createDatabaseAuthorizationStepLabel,
  confirmCreateDatabase,
  showEditDatabasePropertiesDialog,
  editDatabasePropertiesLoading,
  editDatabaseCharset,
  editDatabaseCollation,
  canEditDatabaseComment,
  editDatabaseCommentText,
  editDatabasePropertiesPreviewSql,
  confirmEditDatabaseProperties,
  showCreateNacosNamespaceDialog,
  createNacosNamespaceId,
  createNacosNamespaceName,
  createNacosNamespaceDesc,
  createNacosNamespaceLoading,
  confirmCreateNacosNamespace,
  showEditNacosNamespaceDialog,
  editNacosNamespaceName,
  editNacosNamespaceDesc,
  editNacosNamespaceLoading,
  confirmEditNacosNamespace,
  showDeleteNacosNamespaceConfirm,
  deleteNacosNamespaceLoading,
  confirmDeleteNacosNamespace,
  showRenameMongoCollectionDialog,
  renameMongoCollectionName,
  renameMongoCollectionError,
  renameMongoCollectionPreview,
  renameMongoCollectionLoading,
  confirmRenameMongoCollection,
  showCloneMongoCollectionDialog,
  cloneMongoCollectionName,
  cloneMongoCollectionError,
  cloneMongoCollectionLoading,
  confirmCloneMongoCollection,
  showCreateMongoCollectionDialog,
  createMongoCollectionName,
  createMongoCollectionError,
  createMongoCollectionLoading,
  confirmCreateMongoCollection,
  showCreateMongoIndexDialog,
  showCreateMeilisearchIndexDialog,
  meilisearchCreateIndexUid,
  meilisearchCreateIndexPrimaryKey,
  meilisearchCreateIndexError,
  meilisearchCreateIndexLoading,
  confirmCreateMeilisearchIndex,
  mongoCreateIndexForm,
  mongoCreateIndexFieldOptions,
  mongoCreateIndexError,
  mongoCreateIndexLoading,
  mongoIndexKeyTypes,
  mongoCreateIndexCanSubmit,
  mongoCreateIndexCanAddField,
  addMongoCreateIndexField,
  removeMongoCreateIndexField,
  confirmCreateMongoIndex,
  showMongoIndexManagerDialog,
  showRedisDatabaseAliasDialog,
  redisDatabaseAliasInput,
  redisDatabaseAliasSaving,
  confirmRedisDatabaseAlias,
  clearRedisDatabaseAlias,
  showCreateSchemaDialog,
  createSchemaName,
  confirmCreateSchema,
  showEditSchemaCommentDialog,
  showCompileErrorDialog,
  compileErrorTitle,
  compileErrorMessage,
  schemaCommentText,
  schemaCommentLoading,
  schemaCommentPreviewSql,
  confirmEditSchemaComment,
  canSetCreateDatabaseCharset,
  canSetCreatePostgresEncoding,
  updateCreateDatabaseCharset,
  canEditDatabaseCharsetCollation,
  updateEditDatabaseCharset,
} = toRefs(props.controller);

function pasteTargetsMissing(entries: Array<{ targetName: string }>): boolean {
  return entries.every((entry) => !entry.targetName.trim());
}

function returnToCreateDatabaseDialog() {
  showCreateDatabaseDialog.value = true;
  showCreateDatabasePreviewDialog.value = false;
}

function updateCreateDatabasePreviewDialog(open: boolean) {
  if (open) {
    showCreateDatabasePreviewDialog.value = true;
    return;
  }
  if (createDatabaseAuthorizationApplying.value) return;
  if (createDatabaseAuthorizationResults.value.length === 0) {
    returnToCreateDatabaseDialog();
    return;
  }
  showCreateDatabasePreviewDialog.value = false;
}

function closeCreateDatabaseResult() {
  showCreateDatabasePreviewDialog.value = false;
}

function updateDeleteGroupDialogOpen(open: boolean) {
  if (!open && deletingConnectionGroups.value) return;
  showDeleteGroupConfirm.value = open;
}

function preventDeleteGroupDialogDismiss(event: Event) {
  if (deletingConnectionGroups.value) event.preventDefault();
}

function preventCreateMongoCollectionDialogDismiss(event: Event) {
  if (createMongoCollectionLoading.value) event.preventDefault();
}

const mongoIndexCollectionName = computed(() => node.value.tableName || node.value.label);

function mongoIndexTypeLabel(type: string): string {
  if (type === "1") return t.value("contextMenu.mongoIndexAscending");
  if (type === "-1") return t.value("contextMenu.mongoIndexDescending");
  return type;
}

watch(
  [
    showDeleteConfirm,
    showMoveToNewGroupDialog,
    showDeleteGroupConfirm,
    showRenameObjectDialog,
    showStructurePreviewDialog,
    showStructureDocCopyDialog,
    showDuplicateDialog,
    showPasteDialog,
    showCreateDatabaseDialog,
    showCreateDatabasePreviewDialog,
    showEditDatabasePropertiesDialog,
    showCreateNacosNamespaceDialog,
    showEditNacosNamespaceDialog,
    showDeleteNacosNamespaceConfirm,
    showRenameMongoCollectionDialog,
    showCloneMongoCollectionDialog,
    showCreateMongoCollectionDialog,
    showCreateMongoIndexDialog,
    showCreateMeilisearchIndexDialog,
    showMongoIndexManagerDialog,
    showRedisDatabaseAliasDialog,
    showCreateSchemaDialog,
    showEditSchemaCommentDialog,
    showCompileErrorDialog,
  ],
  (open) => {
    if (open.every((value) => !value)) emit("closed");
  },
);
</script>

<template>
  <Dialog v-model:open="showDeleteConfirm">
    <DialogContent class="sm:max-w-[400px]">
      <DialogHeader>
        <DialogTitle>{{ t("contextMenu.confirmDeleteTitle") }}</DialogTitle>
      </DialogHeader>
      <p class="min-w-0 break-words text-sm text-muted-foreground [overflow-wrap:anywhere]">
        {{ connectionDeleteConfirmMessage() }}
      </p>
      <DialogFooter>
        <Button variant="outline" @click="showDeleteConfirm = false">{{ t("dangerDialog.cancel") }}</Button>
        <Button
          variant="destructive"
          @click="
            showDeleteConfirm = false;
            confirmDelete();
          "
          >{{ connectionDeleteMenuLabel() }}</Button
        >
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog v-model:open="showMoveToNewGroupDialog">
    <DialogContent class="sm:max-w-[360px]">
      <DialogHeader>
        <DialogTitle>{{ t("connectionGroup.createGroup") }}</DialogTitle>
      </DialogHeader>
      <Input v-model="moveToNewGroupName" :placeholder="t('connectionGroup.groupNamePlaceholder')" @keydown.enter.prevent="confirmMoveToNewGroup" />
      <DialogFooter>
        <Button variant="outline" @click="showMoveToNewGroupDialog = false">{{ t("dangerDialog.cancel") }}</Button>
        <Button :disabled="!moveToNewGroupName.trim()" @click="confirmMoveToNewGroup">{{ t("connectionGroup.createGroup") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog :open="showDeleteGroupConfirm" @update:open="updateDeleteGroupDialogOpen">
    <DialogContent class="sm:max-w-[400px]" :show-close-button="!deletingConnectionGroups" @escape-key-down="preventDeleteGroupDialogDismiss" @interact-outside="preventDeleteGroupDialogDismiss">
      <DialogHeader>
        <DialogTitle>{{ t("connectionGroup.deleteGroupConfirmTitle") }}</DialogTitle>
      </DialogHeader>
      <p class="text-sm text-muted-foreground">
        {{ connectionGroupDeleteConfirmMessage() }}
      </p>
      <label class="flex items-start gap-2 rounded-md border border-border/70 px-3 py-2 text-sm" :class="deletingConnectionGroups ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'">
        <input v-model="deleteConnectionsWithGroup" type="checkbox" class="mt-0.5 h-4 w-4 shrink-0 accent-primary" :disabled="deletingConnectionGroups" />
        <span>{{ t("connectionGroup.deleteConnectionsWithGroup") }}</span>
      </label>
      <DialogFooter>
        <Button variant="outline" :disabled="deletingConnectionGroups" @click="showDeleteGroupConfirm = false">{{ t("dangerDialog.cancel") }}</Button>
        <Button variant="destructive" :disabled="deletingConnectionGroups" @click="confirmDeleteGroup">
          <Loader2 v-if="deletingConnectionGroups" class="mr-2 h-4 w-4 animate-spin" />
          {{ connectionGroupDeleteMenuLabel() }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <OraclePackageSaveAsDialog
    :open="packageSaveAsOpen"
    :old-name="packageSaveAsTarget?.objectName || packageSaveAsTarget?.label || ''"
    :new-name="packageSaveAsName"
    :plan="packageSaveAsPlan || null"
    :drafts="packageSaveAsDrafts"
    :error="packageSaveAsError"
    :diagnostic="packageSaveAsDiagnostic"
    :loading="packageSaveAsLoading"
    :validating="packageSaveAsValidating"
    :executing="packageSaveAsExecuting"
    @update:open="packageSaveAsOpen = $event"
    @update:new-name="packageSaveAsName = $event"
    @edit="editPackageSaveAsDraft"
    @validate="validatePackageSaveAsDrafts"
    @reload="validatePackageSaveAsDrafts"
    @confirm="confirmPackageSaveAs"
  />
  <Dialog v-model:open="showRenameObjectDialog">
    <DialogContent :class="isOracleViewRename || isOracleRoutineRename || isOracleTableRename ? 'sm:max-w-[min(90vw,900px)]' : 'sm:max-w-[420px]'">
      <DialogHeader>
        <DialogTitle>{{ renameObjectDialogTitle }}</DialogTitle>
      </DialogHeader>
      <div class="grid gap-3">
        <Input v-model="renameObjectName" :placeholder="t('contextMenu.renameObjectNamePlaceholder')" @keydown.enter.prevent="confirmRenameObject" />
        <OracleViewRenamePreview
          v-if="isOracleViewRename"
          :plan="viewRenamePlan || null"
          :drafts="viewRenameDrafts"
          :loading="viewRenameLoading"
          :validating="viewRenameValidating"
          :executing="viewRenameExecuting"
          @edit="editSidebarViewRenameDraft"
          @validate="validateSidebarViewRenameDrafts()"
          @reload="validateSidebarViewRenameDrafts()"
        />
        <OracleRoutineRenamePreview
          v-else-if="isOracleRoutineRename"
          :plan="routineRenamePlan || null"
          :drafts="routineRenameDrafts"
          :loading="viewRenameLoading"
          :validating="viewRenameValidating"
          :executing="viewRenameExecuting"
          @edit="editSidebarRoutineRenameDraft"
          @validate="validateSidebarRoutineRenameDrafts"
          @reload="refreshRenameObjectPreviewSql()"
        />
        <OracleTableRenamePreview
          v-else-if="isOracleTableRename"
          :plan="tableRenamePlan || null"
          :drafts="tableRenameDrafts"
          :loading="viewRenameLoading"
          :validating="viewRenameValidating"
          :executing="viewRenameExecuting"
          @edit="editSidebarTableRenameDraft"
          @validate="validateSidebarTableRenameDrafts()"
          @reload="validateSidebarTableRenameDrafts()"
        />
        <pre v-else-if="renameObjectPreviewSql" class="max-h-32 min-w-0 max-w-full overflow-auto rounded bg-muted p-3 text-xs whitespace-pre-wrap" v-html="highlight(renameObjectPreviewSql)"></pre>
        <p v-if="renameObjectWarning" class="min-w-0 max-w-full text-sm text-amber-600 dark:text-amber-400">{{ renameObjectWarning }}</p>
        <p v-if="renameObjectError" class="min-w-0 max-w-full overflow-x-auto text-sm text-destructive">{{ renameObjectError }}</p>
      </div>
      <DialogFooter>
        <Button variant="outline" @click="showRenameObjectDialog = false">{{ t("dangerDialog.cancel") }}</Button>
        <Button
          :disabled="!renameObjectName.trim() || renameObjectName.trim() === node.label || viewRenameExecuting || (isOracleViewRename && !viewRenamePlan?.executable) || (isOracleRoutineRename && !routineRenamePlan?.executable) || (isOracleTableRename && !tableRenamePlan?.executable)"
          @click="confirmRenameObject"
        >
          {{ t("contextMenu.renameObject") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog v-model:open="showRenameMongoCollectionDialog">
    <DialogContent class="sm:max-w-[420px]">
      <DialogHeader>
        <DialogTitle>{{ t("contextMenu.renameObjectTitle") }}</DialogTitle>
      </DialogHeader>
      <div class="grid gap-3">
        <Input v-model="renameMongoCollectionName" :placeholder="t('contextMenu.renameObjectNamePlaceholder')" :disabled="renameMongoCollectionLoading" @keydown.enter.prevent="confirmRenameMongoCollection" />
        <pre v-if="renameMongoCollectionPreview" class="max-h-32 min-w-0 max-w-full overflow-auto rounded bg-muted p-3 text-xs whitespace-pre-wrap">{{ renameMongoCollectionPreview }}</pre>
        <p v-if="renameMongoCollectionError" class="min-w-0 max-w-full overflow-x-auto text-sm text-destructive">{{ renameMongoCollectionError }}</p>
      </div>
      <DialogFooter>
        <Button variant="outline" :disabled="renameMongoCollectionLoading" @click="showRenameMongoCollectionDialog = false">{{ t("dangerDialog.cancel") }}</Button>
        <Button :disabled="renameMongoCollectionLoading || !renameMongoCollectionName || renameMongoCollectionName === node.label" @click="confirmRenameMongoCollection">
          <Loader2 v-if="renameMongoCollectionLoading" class="mr-2 h-4 w-4 animate-spin" />
          {{ t("contextMenu.renameObject") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog v-model:open="showCloneMongoCollectionDialog">
    <DialogContent class="sm:max-w-[400px]">
      <DialogHeader>
        <DialogTitle>{{ t("contextMenu.cloneCollectionTitle") }}</DialogTitle>
      </DialogHeader>
      <Input v-model="cloneMongoCollectionName" :placeholder="t('contextMenu.cloneCollectionNamePlaceholder')" :disabled="cloneMongoCollectionLoading" @keydown.enter.prevent="confirmCloneMongoCollection" />
      <p v-if="cloneMongoCollectionError" class="text-sm text-destructive">{{ cloneMongoCollectionError }}</p>
      <DialogFooter>
        <Button variant="outline" :disabled="cloneMongoCollectionLoading" @click="showCloneMongoCollectionDialog = false">{{ t("dangerDialog.cancel") }}</Button>
        <Button :disabled="cloneMongoCollectionLoading || !cloneMongoCollectionName || cloneMongoCollectionName === node.label" @click="confirmCloneMongoCollection">
          <Loader2 v-if="cloneMongoCollectionLoading" class="mr-2 h-4 w-4 animate-spin" />
          {{ t("dangerDialog.confirm") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog v-model:open="showCreateMongoCollectionDialog">
    <DialogContent class="sm:max-w-[400px]" :show-close-button="!createMongoCollectionLoading" @escape-key-down="preventCreateMongoCollectionDialogDismiss" @interact-outside="preventCreateMongoCollectionDialogDismiss">
      <DialogHeader>
        <DialogTitle>{{ t("contextMenu.createCollection") }}</DialogTitle>
      </DialogHeader>
      <Input v-model="createMongoCollectionName" :placeholder="t('contextMenu.createCollectionNamePlaceholder')" :disabled="createMongoCollectionLoading" @keydown.enter.prevent="confirmCreateMongoCollection" />
      <p v-if="createMongoCollectionError" class="min-w-0 max-w-full overflow-x-auto text-sm text-destructive">{{ createMongoCollectionError }}</p>
      <DialogFooter>
        <Button variant="outline" :disabled="createMongoCollectionLoading" @click="showCreateMongoCollectionDialog = false">{{ t("dangerDialog.cancel") }}</Button>
        <Button :disabled="createMongoCollectionLoading || !createMongoCollectionName" @click="confirmCreateMongoCollection">
          <Loader2 v-if="createMongoCollectionLoading" class="mr-2 h-4 w-4 animate-spin" />
          {{ t("contextMenu.createCollection") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog v-model:open="showCreateMongoIndexDialog">
    <DialogContent class="min-w-0 sm:max-w-[600px]">
      <DialogHeader>
        <DialogTitle>{{ t("contextMenu.createMongoIndexTitle", { collection: mongoIndexCollectionName }) }}</DialogTitle>
        <p class="font-mono text-xs text-muted-foreground">{{ node.database }} / {{ mongoIndexCollectionName }}</p>
      </DialogHeader>
      <div class="grid min-w-0 gap-5">
        <section class="grid min-w-0 gap-2">
          <div class="flex items-center justify-between gap-3">
            <span class="text-sm font-medium">{{ t("contextMenu.createMongoIndexFields") }}</span>
            <Button type="button" variant="outline" size="sm" :disabled="mongoCreateIndexLoading || !mongoCreateIndexCanAddField" @click="addMongoCreateIndexField">
              <Plus class="mr-1 h-4 w-4" />
              {{ t("mongo.addField") }}
            </Button>
          </div>
          <div class="flex min-w-0 gap-2 px-0.5 text-xs text-muted-foreground">
            <span class="min-w-0 flex-1">{{ t("mongo.field") }}</span>
            <span class="w-36 shrink-0">{{ t("structureEditor.indexType") }}</span>
            <span class="w-8 shrink-0"></span>
          </div>
          <div v-for="field in mongoCreateIndexForm.fields" :key="field.id" class="flex min-w-0 items-center gap-2">
            <Input v-model="field.path" :list="`mongo-index-fields-${field.id}`" :disabled="mongoCreateIndexLoading" :placeholder="t('mongo.fieldPlaceholder')" :aria-label="t('mongo.field')" class="h-8 min-w-0 flex-1" autocomplete="off" />
            <datalist :id="`mongo-index-fields-${field.id}`">
              <option v-for="option in mongoCreateIndexFieldOptions" :key="option" :value="option"></option>
            </datalist>
            <Select v-model="field.type" :disabled="mongoCreateIndexLoading">
              <SelectTrigger class="h-8 w-36 shrink-0" :aria-label="t('structureEditor.indexType')">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem v-for="type in mongoIndexKeyTypes" :key="type" :value="type">{{ mongoIndexTypeLabel(type) }}</SelectItem>
              </SelectContent>
            </Select>
            <Button type="button" variant="ghost" size="icon" class="h-8 w-8" :disabled="mongoCreateIndexLoading || mongoCreateIndexForm.fields.length === 1" :title="t('structureEditor.remove')" :aria-label="t('structureEditor.remove')" @click="removeMongoCreateIndexField(field.id)">
              <Trash2 class="h-4 w-4" />
            </Button>
          </div>
        </section>

        <label class="grid gap-1.5 text-sm font-medium">
          {{ t("structureEditor.indexName") }}
          <Input v-model="mongoCreateIndexForm.name" :disabled="mongoCreateIndexLoading" :placeholder="t('contextMenu.createMongoIndexNamePlaceholder')" :aria-label="t('structureEditor.indexName')" />
          <span class="text-xs font-normal text-muted-foreground">{{ t("contextMenu.createMongoIndexNameHint") }}</span>
        </label>

        <div class="grid gap-2 rounded-md border p-3 sm:grid-cols-2">
          <label class="flex cursor-pointer items-center justify-between gap-3 text-sm font-medium">
            {{ t("structureEditor.unique") }}
            <Switch v-model="mongoCreateIndexForm.unique" :disabled="mongoCreateIndexLoading" :aria-label="t('structureEditor.unique')" />
          </label>
          <label class="flex cursor-pointer items-center justify-between gap-3 text-sm font-medium">
            {{ t("contextMenu.createMongoIndexSparse") }}
            <Switch v-model="mongoCreateIndexForm.sparse" :disabled="mongoCreateIndexLoading" :aria-label="t('contextMenu.createMongoIndexSparse')" />
          </label>
        </div>
        <p v-if="mongoCreateIndexError" class="min-w-0 max-w-full whitespace-pre-wrap break-all text-sm text-destructive">{{ mongoCreateIndexError }}</p>
      </div>
      <DialogFooter>
        <Button variant="outline" :disabled="mongoCreateIndexLoading" @click="showCreateMongoIndexDialog = false">{{ t("dangerDialog.cancel") }}</Button>
        <Button :disabled="mongoCreateIndexLoading || !mongoCreateIndexCanSubmit" @click="confirmCreateMongoIndex">
          <Loader2 v-if="mongoCreateIndexLoading" class="mr-2 h-4 w-4 animate-spin" />
          {{ t("contextMenu.createMongoIndex") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog v-model:open="showCreateMeilisearchIndexDialog">
    <DialogContent class="sm:max-w-[420px]">
      <DialogHeader>
        <DialogTitle>{{ t("meilisearch.createIndex") }}</DialogTitle>
      </DialogHeader>
      <div class="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
        <label class="grid gap-1.5 text-sm font-medium">
          {{ t("meilisearch.createIndexUid") }}
          <Input v-model="meilisearchCreateIndexUid" :disabled="meilisearchCreateIndexLoading" :placeholder="t('meilisearch.createIndexUidPlaceholder')" @keydown.enter.prevent="confirmCreateMeilisearchIndex" />
        </label>
        <label class="grid gap-1.5 text-sm font-medium">
          {{ t("meilisearch.createIndexPrimaryKey") }}
          <Input v-model="meilisearchCreateIndexPrimaryKey" :disabled="meilisearchCreateIndexLoading" :placeholder="t('meilisearch.createIndexPrimaryKeyPlaceholder')" />
          <span class="text-xs font-normal text-muted-foreground">{{ t("meilisearch.createIndexPrimaryKeyHelp") }}</span>
        </label>
        <p v-if="meilisearchCreateIndexError" class="min-w-0 max-w-full whitespace-pre-wrap break-all text-sm text-destructive">{{ meilisearchCreateIndexError }}</p>
      </div>
      <DialogFooter>
        <Button variant="outline" :disabled="meilisearchCreateIndexLoading" @click="showCreateMeilisearchIndexDialog = false">{{ t("dangerDialog.cancel") }}</Button>
        <Button :disabled="meilisearchCreateIndexLoading || !meilisearchCreateIndexUid.trim()" @click="confirmCreateMeilisearchIndex">
          <Loader2 v-if="meilisearchCreateIndexLoading" class="mr-2 h-4 w-4 animate-spin" />
          {{ t("meilisearch.createIndex") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog v-model:open="showRedisDatabaseAliasDialog">
    <DialogContent class="sm:max-w-[420px]">
      <DialogHeader>
        <DialogTitle>{{ t("redis.databaseAliasTitle", { db: node.database }) }}</DialogTitle>
      </DialogHeader>
      <div class="grid gap-2">
        <Input v-model="redisDatabaseAliasInput" :placeholder="t('redis.databaseAliasPlaceholder')" :disabled="redisDatabaseAliasSaving" @keydown.enter.prevent="confirmRedisDatabaseAlias" />
        <p class="text-xs text-muted-foreground">{{ t("redis.databaseAliasHint") }}</p>
      </div>
      <DialogFooter>
        <Button variant="outline" :disabled="redisDatabaseAliasSaving" @click="clearRedisDatabaseAlias">{{ t("redis.clearDatabaseAlias") }}</Button>
        <Button variant="outline" :disabled="redisDatabaseAliasSaving" @click="showRedisDatabaseAliasDialog = false">{{ t("dangerDialog.cancel") }}</Button>
        <Button :disabled="redisDatabaseAliasSaving || !redisDatabaseAliasInput.trim()" @click="confirmRedisDatabaseAlias">
          <Loader2 v-if="redisDatabaseAliasSaving" class="mr-2 h-4 w-4 animate-spin" />
          {{ t("common.save") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog v-model:open="showStructurePreviewDialog">
    <DialogContent class="sm:max-w-[760px]">
      <DialogHeader>
        <DialogTitle>{{ structurePreviewTitle || t("contextMenu.exportStructure") }}</DialogTitle>
      </DialogHeader>
      <div class="h-[56vh] min-h-64">
        <div v-if="isLoadingStructurePreview" class="flex h-full items-center justify-center gap-2 rounded bg-muted/40 p-3 text-sm text-muted-foreground">
          <Loader2 class="h-4 w-4 animate-spin" />
          <span>{{ t("contextMenu.exportStructureLoading") }}</span>
        </div>
        <div v-else-if="structurePreviewError" class="h-full overflow-auto rounded bg-muted/40 p-3 text-sm text-destructive">{{ structurePreviewError }}</div>
        <pre v-else class="h-full overflow-auto rounded bg-muted p-3 text-xs whitespace-pre-wrap" v-html="highlight(structurePreviewSql)"></pre>
      </div>
      <DialogFooter>
        <DdlStorageToggle :database-type="structurePreviewDdlStorageType" :disabled="isLoadingStructurePreview" :preferences="previewDdlPreferences" @update:preferences="updatePreviewDdlPreferences" class="mr-auto" />
        <Button variant="outline" @click="showStructurePreviewDialog = false">
          <X class="h-4 w-4" />
          {{ t("dangerDialog.cancel") }}
        </Button>
        <Button variant="outline" :disabled="isLoadingStructurePreview || !structurePreviewSql" @click="copyStructurePreview">
          <Clipboard class="h-4 w-4" />
          {{ t("contextMenu.copyStructure") }}
        </Button>
        <Button :disabled="isLoadingStructurePreview || !structurePreviewSql" @click="saveStructurePreview">
          <Upload class="h-4 w-4" />
          {{ t("contextMenu.saveStructure") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog v-model:open="showStructureDocCopyDialog">
    <DialogContent class="sm:max-w-[760px]">
      <DialogHeader>
        <DialogTitle>{{ structureDocCopyTitle || t("contextMenu.copyStructureAs") }}</DialogTitle>
      </DialogHeader>
      <div class="grid gap-3">
        <p class="text-sm text-muted-foreground">{{ t("contextMenu.structureDocCopyFallbackHint") }}</p>
        <textarea readonly class="max-h-[56vh] min-h-64 resize-y overflow-auto rounded bg-muted p-3 font-mono text-xs whitespace-pre" :value="structureDocCopyText" @focus="selectTextareaContent"></textarea>
      </div>
      <DialogFooter>
        <Button variant="outline" @click="showStructureDocCopyDialog = false">{{ t("dangerDialog.cancel") }}</Button>
        <Button :disabled="!structureDocCopyText" @click="copyStructureDocText">
          <Clipboard class="h-4 w-4" />
          {{ t("contextMenu.copyStructure") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog v-model:open="showDuplicateDialog">
    <DialogContent class="sm:max-w-[400px]">
      <DialogHeader>
        <DialogTitle>{{ t("contextMenu.duplicateNameTitle") }}</DialogTitle>
      </DialogHeader>
      <Input v-model="duplicateTableName" :placeholder="t('contextMenu.duplicateNamePlaceholder')" @keydown.enter.prevent="confirmDuplicateStructure" />
      <DialogFooter>
        <Button variant="outline" @click="showDuplicateDialog = false">{{ t("dangerDialog.cancel") }}</Button>
        <Button :disabled="!duplicateTableName.trim()" @click="confirmDuplicateStructure">{{ t("dangerDialog.confirm") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog v-model:open="showPasteDialog">
    <DialogContent class="sm:max-w-[500px]">
      <DialogHeader>
        <DialogTitle>{{ pasteTableFromClipboard ? (pasteTableEntries.length > 1 ? t("contextMenu.batchPasteTitle") : t("contextMenu.pasteTableConfirmTitle")) : t("contextMenu.duplicateNameTitle") }}</DialogTitle>
      </DialogHeader>
      <div class="space-y-4">
        <div class="flex gap-2">
          <label class="flex items-center gap-1.5 text-sm cursor-pointer" :class="{ 'opacity-50 cursor-not-allowed': !pasteTableDataCopySupported }">
            <input v-model="pasteTableMode" type="radio" value="structure-and-data" class="accent-primary" :disabled="!pasteTableDataCopySupported" />
            {{ t("contextMenu.pasteOptionStructureAndData") }}
          </label>
          <label class="flex items-center gap-1.5 text-sm cursor-pointer">
            <input v-model="pasteTableMode" type="radio" value="structure-only" class="accent-primary" />
            {{ t("contextMenu.pasteOptionStructureOnly") }}
          </label>
          <label class="flex items-center gap-1.5 text-sm cursor-pointer" :class="{ 'opacity-50 cursor-not-allowed': !pasteTableDataCopySupported }">
            <input v-model="pasteTableMode" type="radio" value="data-only" class="accent-primary" :disabled="!pasteTableDataCopySupported" />
            {{ t("contextMenu.pasteOptionDataOnly") }}
          </label>
        </div>
        <div class="space-y-2 max-h-64 overflow-y-auto">
          <div v-for="(entry, idx) in pasteTableEntries" :key="idx" class="flex items-center gap-2">
            <span class="text-sm text-muted-foreground truncate min-w-0 flex-shrink basis-1/3" :title="entry.sourceName">{{ entry.sourceName }}</span>
            <span class="text-xs text-muted-foreground flex-shrink-0">&rarr;</span>
            <Input v-model="entry.targetName" class="flex-1 h-8 text-sm" :placeholder="t('contextMenu.duplicateNamePlaceholder')" />
          </div>
        </div>
      </div>
      <DialogFooter>
        <Button variant="outline" @click="showPasteDialog = false">{{ t("dangerDialog.cancel") }}</Button>
        <Button :disabled="pasteTargetsMissing(pasteTableEntries)" @click="confirmPasteTable">{{ t("dangerDialog.confirm") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog v-model:open="showCreateDatabaseDialog">
    <DialogContent class="sm:max-w-[400px]">
      <DialogHeader>
        <DialogTitle>{{ t("contextMenu.createDatabase") }}</DialogTitle>
      </DialogHeader>
      <Input v-model="createDatabaseName" :placeholder="t('contextMenu.createDatabaseNamePlaceholder')" @keydown.enter.prevent="confirmCreateDatabase" />
      <div v-if="sqlServerCollation" class="grid gap-1.5">
        <label class="text-xs font-medium text-muted-foreground">{{ t("contextMenu.createDatabaseCollation") }}</label>
        <SearchableSelect
          v-model="sqlServerCollation.selected"
          :options="sqlServerCollation.options"
          :placeholder="t('common.default')"
          :search-placeholder="t('contextMenu.createDatabaseCollationSearchPlaceholder')"
          :empty-text="t('contextMenu.createDatabaseCollationEmpty')"
          :loading-text="t('contextMenu.createDatabaseCollationLoading')"
          :loading="sqlServerCollation.loading"
          clearable
          trigger-class="h-9 w-full max-w-none justify-between border bg-background px-3 text-sm shadow-xs hover:bg-accent"
          content-class="w-[var(--reka-popover-trigger-width)]"
        />
      </div>
      <div v-else-if="canSetCreateDatabaseCharset || canSetCreatePostgresEncoding" class="grid gap-2">
        <div class="grid gap-1.5">
          <label class="text-xs font-medium text-muted-foreground">{{ t("contextMenu.createDatabaseCharset") }}</label>
          <SearchableSelect
            :model-value="createDatabaseCharset"
            :options="createDatabaseCharsetOptions"
            :placeholder="t(canSetCreatePostgresEncoding ? 'common.default' : 'contextMenu.createDatabaseCharsetPlaceholder')"
            :search-placeholder="t('contextMenu.createDatabaseCharsetSearchPlaceholder')"
            :empty-text="t('contextMenu.createDatabaseCharsetEmpty')"
            :loading-text="t('contextMenu.createDatabaseCharsetLoading')"
            :loading="createDatabaseCharsetLoading"
            :normalize-custom="normalizeCreateDatabaseCharset"
            :allow-custom="!canSetCreatePostgresEncoding"
            :display-name="(value) => value || t('common.default')"
            trigger-variant="outline"
            trigger-class="h-9 w-full max-w-none justify-between border bg-background px-3 text-sm shadow-xs hover:bg-accent"
            content-class="w-[var(--reka-popover-trigger-width)]"
            @update:model-value="updateCreateDatabaseCharset"
          >
            <template #custom-option-label="{ value }">
              <span class="truncate">{{ t("contextMenu.createDatabaseCharsetCustomOption", { value }) }}</span>
            </template>
          </SearchableSelect>
          <p v-if="canSetCreatePostgresEncoding" class="text-xs text-muted-foreground">{{ t("contextMenu.createPostgresDatabaseEncodingHint") }}</p>
        </div>
        <!-- The gbase8s locale path has no collations; only show the picker when the selected
             charset actually has collation options (MySQL always does). -->
        <div v-if="createDatabaseCollationOptionsForCharset(createDatabaseCharset, createDatabaseCollationsByCharset).length > 0" class="grid gap-1.5">
          <label class="text-xs font-medium text-muted-foreground">{{ t("contextMenu.createDatabaseCollation") }}</label>
          <SearchableSelect
            v-model="createDatabaseCollation"
            :options="createDatabaseCollationOptionsForCharset(createDatabaseCharset, createDatabaseCollationsByCharset)"
            :placeholder="t('contextMenu.createDatabaseCollationPlaceholder')"
            :search-placeholder="t('contextMenu.createDatabaseCollationSearchPlaceholder')"
            :empty-text="t('contextMenu.createDatabaseCollationEmpty')"
            :loading-text="t('contextMenu.createDatabaseCollationLoading')"
            :loading="createDatabaseCharsetLoading"
            :normalize-custom="normalizeCreateDatabaseCharset"
            allow-custom
            trigger-variant="outline"
            trigger-class="h-9 w-full max-w-none justify-between border bg-background px-3 text-sm shadow-xs hover:bg-accent"
            content-class="w-[var(--reka-popover-trigger-width)]"
          >
            <template #custom-option-label="{ value }">
              <span class="truncate">{{ t("contextMenu.createDatabaseCollationCustomOption", { value }) }}</span>
            </template>
          </SearchableSelect>
        </div>
      </div>
      <div v-if="createDatabaseUsersLoading || createDatabaseUsers.length > 0" class="grid gap-2">
        <div class="flex items-center justify-between gap-2">
          <div>
            <div class="text-xs font-medium text-muted-foreground">{{ t("contextMenu.createDatabaseUsers") }}</div>
            <div class="mt-1 text-[11px] text-muted-foreground">{{ t("contextMenu.createDatabaseUsersHint") }}</div>
          </div>
          <span class="text-[11px] text-muted-foreground">{{ t("contextMenu.createDatabaseUsersSelected", { count: createDatabaseSelectedUsers.length }) }}</span>
        </div>
        <div class="max-h-40 overflow-auto rounded-md border">
          <div v-if="createDatabaseUsersLoading" class="flex items-center gap-2 p-3 text-xs text-muted-foreground">
            <Loader2 class="h-3.5 w-3.5 animate-spin" />
            {{ t("contextMenu.createDatabaseUsersLoading") }}
          </div>
          <template v-else>
            <button v-for="user in createDatabaseUsers" :key="createDatabaseUserKey(user)" type="button" class="flex w-full items-center gap-2 border-b px-3 py-2 text-left text-xs last:border-b-0 hover:bg-muted/50" @click="toggleCreateDatabaseUser(user)">
              <span class="flex h-3.5 w-3.5 items-center justify-center rounded border" :class="createDatabaseUserSelected(user) ? 'border-primary bg-primary text-primary-foreground' : 'border-border'">
                <Check v-if="createDatabaseUserSelected(user)" class="h-2.5 w-2.5" />
              </span>
              <span class="truncate">{{ createDatabaseUserLabel(user) }}</span>
            </button>
          </template>
        </div>
      </div>
      <DialogFooter>
        <Button variant="outline" @click="showCreateDatabaseDialog = false">{{ t("dangerDialog.cancel") }}</Button>
        <Button :disabled="!createDatabaseName.trim()" @click="confirmCreateDatabase">{{ t("contextMenu.previewCreateDatabaseSql") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog :open="showCreateDatabasePreviewDialog" @update:open="updateCreateDatabasePreviewDialog">
    <DialogContent class="sm:max-w-[720px] grid-rows-[auto_minmax(0,1fr)_auto]">
      <DialogHeader>
        <DialogTitle>{{ t("contextMenu.createDatabaseSqlPreview") }}</DialogTitle>
      </DialogHeader>
      <div class="grid min-h-0 max-h-full min-w-0 gap-3 overflow-hidden" :class="createDatabaseAuthorizationResults.length > 0 ? 'h-[70vh] grid-rows-[minmax(0,1fr)_minmax(0,1fr)]' : 'h-[48vh] grid-rows-[minmax(0,1fr)]'">
        <pre class="min-h-0 min-w-0 overflow-auto overscroll-contain whitespace-pre-wrap rounded-md border bg-muted/30 p-3 font-mono text-xs leading-5" v-html="highlight(createDatabasePreviewSql)" />
        <div v-if="createDatabaseAuthorizationResults.length > 0" class="grid min-h-0 min-w-0 content-start gap-2 overflow-y-auto overscroll-contain rounded-md border p-3">
          <div v-for="result in createDatabaseAuthorizationResults" :key="result.step.id" class="flex items-start gap-2 text-xs">
            <Check v-if="result.status === 'success'" class="mt-0.5 h-3.5 w-3.5 shrink-0 text-green-600" />
            <AlertTriangle v-else-if="result.status === 'failed'" class="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" />
            <span v-else class="mt-1 h-2 w-2 shrink-0 rounded-full bg-muted-foreground" />
            <span class="min-w-0">
              <span class="block">{{ createDatabaseAuthorizationStepLabel(result) }}</span>
              <span v-if="result.message" class="mt-0.5 block break-all text-destructive">{{ result.message }}</span>
              <span v-else-if="result.status === 'skipped'" class="mt-0.5 block text-muted-foreground">{{ t("contextMenu.createDatabaseStepSkipped") }}</span>
            </span>
          </div>
        </div>
      </div>
      <DialogFooter>
        <template v-if="createDatabaseAuthorizationResults.length === 0">
          <Button variant="outline" :disabled="createDatabaseAuthorizationApplying" @click="updateCreateDatabasePreviewDialog(false)">{{ t("dangerDialog.cancel") }}</Button>
          <Button :disabled="createDatabaseAuthorizationApplying" @click="applyCreateDatabaseAuthorizationPlan">
            <Loader2 v-if="createDatabaseAuthorizationApplying" class="mr-1.5 h-3.5 w-3.5 animate-spin" />
            {{ t("contextMenu.applyCreateDatabaseSql") }}
          </Button>
        </template>
        <Button v-else @click="closeCreateDatabaseResult">{{ t("contextMenu.closeCreateDatabaseResult") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog v-model:open="showEditDatabasePropertiesDialog">
    <DialogContent class="sm:max-w-[460px]">
      <DialogHeader>
        <DialogTitle>{{ t("contextMenu.editDatabasePropertiesTitle", { name: node.label }) }}</DialogTitle>
      </DialogHeader>
      <div class="grid gap-3">
        <div v-if="canEditDatabaseCharsetCollation" class="grid gap-3">
          <div class="grid gap-1.5">
            <label class="text-xs font-medium text-muted-foreground">{{ t("contextMenu.createDatabaseCharset") }}</label>
            <SearchableSelect
              :model-value="editDatabaseCharset"
              :options="createDatabaseCharsetOptions"
              :placeholder="t('contextMenu.createDatabaseCharsetPlaceholder')"
              :search-placeholder="t('contextMenu.createDatabaseCharsetSearchPlaceholder')"
              :empty-text="t('contextMenu.createDatabaseCharsetEmpty')"
              :loading-text="t('contextMenu.createDatabaseCharsetLoading')"
              :loading="createDatabaseCharsetLoading"
              :normalize-custom="normalizeCreateDatabaseCharset"
              allow-custom
              trigger-variant="outline"
              trigger-class="h-9 w-full max-w-none justify-between border bg-background px-3 text-sm shadow-xs hover:bg-accent"
              content-class="w-[var(--reka-popover-trigger-width)]"
              @update:model-value="updateEditDatabaseCharset"
            >
              <template #custom-option-label="{ value }">
                <span class="truncate">{{ t("contextMenu.createDatabaseCharsetCustomOption", { value }) }}</span>
              </template>
            </SearchableSelect>
          </div>
          <div class="grid gap-1.5">
            <label class="text-xs font-medium text-muted-foreground">{{ t("contextMenu.createDatabaseCollation") }}</label>
            <SearchableSelect
              v-model="editDatabaseCollation"
              :options="createDatabaseCollationOptionsForCharset(editDatabaseCharset, createDatabaseCollationsByCharset)"
              :placeholder="t('contextMenu.createDatabaseCollationPlaceholder')"
              :search-placeholder="t('contextMenu.createDatabaseCollationSearchPlaceholder')"
              :empty-text="t('contextMenu.createDatabaseCollationEmpty')"
              :loading-text="t('contextMenu.createDatabaseCollationLoading')"
              :loading="createDatabaseCharsetLoading"
              :normalize-custom="normalizeCreateDatabaseCharset"
              allow-custom
              trigger-variant="outline"
              trigger-class="h-9 w-full max-w-none justify-between border bg-background px-3 text-sm shadow-xs hover:bg-accent"
              content-class="w-[var(--reka-popover-trigger-width)]"
            >
              <template #custom-option-label="{ value }">
                <span class="truncate">{{ t("contextMenu.createDatabaseCollationCustomOption", { value }) }}</span>
              </template>
            </SearchableSelect>
          </div>
        </div>
        <div v-if="canEditDatabaseComment" class="grid gap-1.5">
          <label class="text-xs font-medium text-muted-foreground">{{ t("contextMenu.editDatabaseComment") }}</label>
          <textarea
            v-model="editDatabaseCommentText"
            class="min-h-28 w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm outline-none transition-colors focus:border-ring focus:ring-1 focus:ring-ring/40"
            :placeholder="t('contextMenu.editDatabaseCommentPlaceholder')"
            :disabled="editDatabasePropertiesLoading"
            @keydown.meta.enter.prevent="confirmEditDatabaseProperties"
            @keydown.ctrl.enter.prevent="confirmEditDatabaseProperties"
          ></textarea>
        </div>
        <pre v-if="editDatabasePropertiesPreviewSql" class="max-h-32 overflow-auto rounded bg-muted p-3 text-xs whitespace-pre-wrap" v-html="highlight(editDatabasePropertiesPreviewSql)"></pre>
      </div>
      <DialogFooter>
        <Button variant="outline" :disabled="editDatabasePropertiesLoading" @click="showEditDatabasePropertiesDialog = false">{{ t("dangerDialog.cancel") }}</Button>
        <Button :disabled="editDatabasePropertiesLoading" @click="confirmEditDatabaseProperties">
          {{ editDatabasePropertiesLoading ? t("contextMenu.editDatabasePropertiesSaving") : t("dangerDialog.confirm") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog v-model:open="showCreateNacosNamespaceDialog">
    <DialogContent class="sm:max-w-[420px]">
      <DialogHeader>
        <DialogTitle>{{ t("nacos.createNamespace") }}</DialogTitle>
      </DialogHeader>
      <div class="grid gap-3">
        <div class="grid gap-1.5">
          <label class="text-xs font-medium text-muted-foreground">{{ t("nacos.namespaceId") }}</label>
          <Input v-model="createNacosNamespaceId" :placeholder="t('nacos.namespaceIdPlaceholder')" @keydown.enter.prevent="confirmCreateNacosNamespace" />
        </div>
        <div class="grid gap-1.5">
          <label class="text-xs font-medium text-muted-foreground">{{ t("nacos.namespaceName") }}</label>
          <Input v-model="createNacosNamespaceName" :placeholder="t('nacos.namespaceNamePlaceholder')" @keydown.enter.prevent="confirmCreateNacosNamespace" />
        </div>
        <div class="grid gap-1.5">
          <label class="text-xs font-medium text-muted-foreground">{{ t("nacos.namespaceDesc") }}</label>
          <Input v-model="createNacosNamespaceDesc" :placeholder="t('nacos.namespaceDescPlaceholder')" @keydown.enter.prevent="confirmCreateNacosNamespace" />
        </div>
      </div>
      <DialogFooter>
        <Button variant="outline" :disabled="createNacosNamespaceLoading" @click="showCreateNacosNamespaceDialog = false">{{ t("dangerDialog.cancel") }}</Button>
        <Button :disabled="!createNacosNamespaceName.trim() || createNacosNamespaceLoading" @click="confirmCreateNacosNamespace">
          {{ createNacosNamespaceLoading ? t("nacos.creatingNamespace") : t("dangerDialog.confirm") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog v-model:open="showEditNacosNamespaceDialog">
    <DialogContent class="sm:max-w-[420px]">
      <DialogHeader>
        <DialogTitle>{{ t("nacos.editNamespace") }}</DialogTitle>
      </DialogHeader>
      <div class="grid gap-3">
        <div class="grid gap-1.5">
          <label class="text-xs font-medium text-muted-foreground">{{ t("nacos.namespaceName") }}</label>
          <Input v-model="editNacosNamespaceName" :placeholder="t('nacos.namespaceNamePlaceholder')" @keydown.enter.prevent="confirmEditNacosNamespace" />
        </div>
        <div class="grid gap-1.5">
          <label class="text-xs font-medium text-muted-foreground">{{ t("nacos.namespaceDesc") }}</label>
          <Input v-model="editNacosNamespaceDesc" :placeholder="t('nacos.namespaceDescPlaceholder')" @keydown.enter.prevent="confirmEditNacosNamespace" />
        </div>
      </div>
      <DialogFooter>
        <Button variant="outline" :disabled="editNacosNamespaceLoading" @click="showEditNacosNamespaceDialog = false">{{ t("dangerDialog.cancel") }}</Button>
        <Button :disabled="!editNacosNamespaceName.trim() || editNacosNamespaceLoading" @click="confirmEditNacosNamespace">
          {{ editNacosNamespaceLoading ? t("nacos.updatingNamespace") : t("dangerDialog.confirm") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog v-model:open="showDeleteNacosNamespaceConfirm">
    <DialogContent class="sm:max-w-[420px]">
      <DialogHeader>
        <DialogTitle>{{ t("nacos.deleteNamespace") }}</DialogTitle>
      </DialogHeader>
      <div class="flex items-start gap-3 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm">
        <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
        <p class="min-w-0 break-words text-muted-foreground [overflow-wrap:anywhere]">
          {{ t("nacos.deleteNamespaceDescription", { name: node.nacosNamespaceName || node.label, id: node.nacosNamespace || "public" }) }}
        </p>
      </div>
      <DialogFooter>
        <Button variant="outline" :disabled="deleteNacosNamespaceLoading" @click="showDeleteNacosNamespaceConfirm = false">{{ t("dangerDialog.cancel") }}</Button>
        <Button variant="destructive" :disabled="deleteNacosNamespaceLoading" @click="confirmDeleteNacosNamespace">
          {{ deleteNacosNamespaceLoading ? t("nacos.deletingNamespace") : t("dangerDialog.confirm") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog v-model:open="showCreateSchemaDialog">
    <DialogContent class="sm:max-w-[400px]">
      <DialogHeader>
        <DialogTitle>{{ t("contextMenu.createSchema") }}</DialogTitle>
      </DialogHeader>
      <Input v-model="createSchemaName" :placeholder="t('contextMenu.createSchemaNamePlaceholder')" @keydown.enter.prevent="confirmCreateSchema" />
      <DialogFooter>
        <Button variant="outline" @click="showCreateSchemaDialog = false">{{ t("dangerDialog.cancel") }}</Button>
        <Button :disabled="!createSchemaName.trim()" @click="confirmCreateSchema">{{ t("dangerDialog.confirm") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog v-model:open="showEditSchemaCommentDialog">
    <DialogContent class="sm:max-w-[520px]">
      <DialogHeader>
        <DialogTitle>{{ t("contextMenu.editSchemaCommentTitle", { name: node.label }) }}</DialogTitle>
      </DialogHeader>
      <div class="grid gap-3">
        <textarea
          v-model="schemaCommentText"
          class="min-h-28 w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm outline-none transition-colors focus:border-ring focus:ring-1 focus:ring-ring/40"
          :placeholder="t('contextMenu.schemaCommentPlaceholder')"
          :disabled="schemaCommentLoading"
          @keydown.meta.enter.prevent="confirmEditSchemaComment"
          @keydown.ctrl.enter.prevent="confirmEditSchemaComment"
        ></textarea>
        <pre v-if="schemaCommentPreviewSql" class="max-h-32 overflow-auto rounded bg-muted p-3 text-xs whitespace-pre-wrap" v-html="highlight(schemaCommentPreviewSql)"></pre>
      </div>
      <DialogFooter>
        <Button variant="outline" :disabled="schemaCommentLoading" @click="showEditSchemaCommentDialog = false">{{ t("dangerDialog.cancel") }}</Button>
        <Button :disabled="schemaCommentLoading" @click="confirmEditSchemaComment">
          {{ schemaCommentLoading ? t("contextMenu.schemaCommentSaving") : t("dangerDialog.confirm") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog v-model:open="showCompileErrorDialog">
    <DialogContent class="sm:max-w-[560px]">
      <DialogHeader>
        <DialogTitle>{{ compileErrorTitle }}</DialogTitle>
      </DialogHeader>
      <pre class="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded bg-destructive/5 p-3 text-sm text-destructive">{{ compileErrorMessage }}</pre>
      <DialogFooter>
        <Button v-if="controller.hasTriggerActionFeedback" variant="outline" :disabled="controller.triggerRecoveryBusy" :aria-busy="controller.triggerRecoveryBusy" @click="controller.refreshTriggerActionFeedback()">
          <Loader2 v-if="controller.triggerRecoveryBusy" class="mr-2 size-4 animate-spin" aria-hidden="true" />{{ t("oracleTrigger.verifyReadOnly") }}
        </Button>
        <Button v-if="controller.hasTriggerActionFeedback" variant="outline" @click="controller.viewTriggerActionSource()">{{ t("contextMenu.viewSource") }}</Button>
        <Button @click="showCompileErrorDialog = false">{{ t("common.close") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <SidebarMongoIndexManagerDialog v-if="showMongoIndexManagerDialog" :controller="controller" />
</template>
