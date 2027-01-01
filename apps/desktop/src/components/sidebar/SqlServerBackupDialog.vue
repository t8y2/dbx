<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { sqlServerBackupDraft, type BackupAction } from "@/lib/sidebar/sqlServerBackup";

const props = defineProps<{ database: string; connectionName: string }>();
const emit = defineEmits<{ close: []; draft: [sql: string] }>();
const { t } = useI18n();
const action = ref<BackupAction>("backup");
const path = ref("");
const position = ref("");
const target = ref("");
const newFile = () => ({ name: "", path: "" });
const moves = ref([newFile(), newFile()]);
const needsFiles = computed(() => action.value === "verify" || action.value === "restore");
const sql = computed(() => sqlServerBackupDraft(action.value, { database: props.database, path: path.value, position: position.value, target: target.value, moves: moves.value }));

// 介质和备份集共同决定逻辑文件清单。
watch(path, () => (position.value = ""));
watch([path, position], () => {
  moves.value = [newFile(), newFile()];
});
</script>

<template>
  <Dialog :open="true" @update:open="!$event && emit('close')">
    <DialogContent class="max-h-[90vh] overflow-y-auto sm:max-w-[660px]">
      <DialogHeader>
        <DialogTitle>{{ t("sqlServerBackup.title") }}</DialogTitle>
        <DialogDescription class="break-all">{{ connectionName }} / {{ database }}</DialogDescription>
      </DialogHeader>
      <div class="grid gap-2">
        <Label for="bak-path">{{ t("sqlServerBackup.path") }}</Label>
        <Input id="bak-path" v-model="path" placeholder="D:\Backup\orders.bak" />
        <select id="bak-action" v-model="action" class="h-8 rounded-md border bg-background px-2 text-sm" :aria-label="t('sqlServerBackup.title')">
          <option value="backup">{{ t("sqlServerBackup.backup") }}</option>
          <option value="header">RESTORE HEADERONLY</option>
          <option value="files">RESTORE FILELISTONLY</option>
          <option value="verify">RESTORE VERIFYONLY</option>
          <option value="restore">{{ t("sqlServerBackup.restore") }}</option>
        </select>
        <template v-if="action === 'files' || needsFiles">
          <Label for="bak-position">HEADERONLY → Position</Label>
          <Input id="bak-position" v-model="position" inputmode="numeric" placeholder="1 … 32767" />
        </template>
        <template v-if="action === 'restore'">
          <Label for="bak-target">{{ t("sqlFile.newDatabasePlaceholder") }}</Label>
          <Input id="bak-target" v-model="target" maxlength="128" />
        </template>
        <template v-if="needsFiles">
          <div class="flex items-center justify-between gap-2">
            <span class="text-sm">{{ t("sqlServerBackup.files") }}</span>
            <Button size="sm" variant="outline" @click="moves.push(newFile())">+ MOVE</Button>
          </div>
          <div v-for="(file, index) in moves" :key="index" class="flex items-center gap-2">
            <Input v-model="file.name" class="w-1/3" placeholder="LogicalName" :aria-label="`LogicalName ${index + 1}`" />
            <Input v-model="file.path" class="min-w-0 flex-1" :placeholder="index === 0 ? 'D:\\Data\\orders.mdf' : 'D:\\Data\\orders.ldf'" :aria-label="`MOVE TO ${index + 1}`" />
            <Button v-if="moves.length > 2" variant="ghost" size="sm" @click="moves.splice(index, 1)">{{ t("common.remove") }}</Button>
          </div>
        </template>
      </div>
      <pre v-if="sql" class="max-h-44 overflow-auto rounded-md bg-muted p-3 text-xs break-all whitespace-pre-wrap">{{ sql }}</pre>
      <p v-else-if="path" class="text-sm text-destructive">{{ t("sqlServerBackup.invalid") }}</p>
      <p class="text-xs text-muted-foreground">{{ t("sqlServerBackup.hint") }}</p>
      <DialogFooter>
        <Button variant="outline" @click="emit('close')">{{ t("common.cancel") }}</Button>
        <Button :disabled="!sql" @click="sql && emit('draft', sql)">{{ t("grid.openSqlInNewQuery") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
