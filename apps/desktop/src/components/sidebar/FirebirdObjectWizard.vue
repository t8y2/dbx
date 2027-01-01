<script setup lang="ts">
import { computed, reactive } from "vue";
import { useI18n } from "vue-i18n";
import { Plus, X } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { firebirdObjectWizardSql, firebirdTriggerEvents, type FirebirdWizardDraft } from "@/lib/sidebar/firebirdObjectWizard";

const props = defineProps<{ kind: "procedure" | "trigger"; table?: string; database: string }>();
const emit = defineEmits<{ close: []; confirm: [sql: string] }>();
const { t } = useI18n();
const fields = { name: "", declarations: "", body: "" };
const draft = reactive<FirebirdWizardDraft>(props.kind === "trigger" ? { ...fields, kind: "trigger", table: props.table ?? "", active: true, timing: "BEFORE", events: ["INSERT"], position: "0" } : { ...fields, kind: "procedure", inputs: [], outputs: [] });
const sql = computed(() => firebirdObjectWizardSql(draft));
const parameterGroups = computed(() =>
  draft.kind === "procedure"
    ? [
        { label: t("contextMenu.inputParameters", { count: draft.inputs.length }), rows: draft.inputs },
        { label: t("contextMenu.outputParameters", { count: draft.outputs.length }), rows: draft.outputs },
      ]
    : [],
);
</script>

<template>
  <Dialog open @update:open="!$event && emit('close')">
    <DialogContent class="max-h-[90vh] overflow-auto sm:max-w-[880px]">
      <DialogHeader>
        <DialogTitle>{{ t(draft.kind === "trigger" ? "contextMenu.createTrigger" : "contextMenu.createProcedure") }} · {{ t("contextMenu.firebirdWizard") }}</DialogTitle>
        <DialogDescription>{{ database }} · {{ t("contextMenu.firebirdWizardHint") }}</DialogDescription>
      </DialogHeader>
      <div class="grid min-w-0 gap-4 text-xs md:grid-cols-2">
        <div class="grid min-w-0 content-start gap-3">
          <label class="grid gap-1">{{ t("contextMenu.name") }}<Input v-model="draft.name" :placeholder="draft.kind === 'trigger' ? 'TRG_ORDERS' : 'GET_ORDERS'" /></label>
          <template v-if="draft.kind === 'trigger'">
            <label class="grid gap-1">{{ t("structureEditor.tableName") }}<Input v-model="draft.table" placeholder="ORDERS" /></label>
            <div class="flex items-end gap-4">
              <label class="grid gap-1"
                >{{ t("objects.triggerTiming") }}
                <select v-model="draft.timing" class="h-8 rounded-md border bg-background px-2">
                  <option>BEFORE</option>
                  <option>AFTER</option>
                </select>
              </label>
              <label class="grid max-w-28 gap-1">POSITION<Input v-model="draft.position" inputmode="numeric" placeholder="0–32767" /></label>
              <label class="flex h-8 items-center gap-1"><input v-model="draft.active" type="checkbox" />{{ t("objects.enabled") }}</label>
            </div>
            <fieldset class="flex flex-wrap gap-4">
              <legend class="mb-1">{{ t("objects.triggerEvent") }}</legend>
              <label v-for="event in firebirdTriggerEvents" :key="event" class="flex items-center gap-1"><input v-model="draft.events" type="checkbox" :value="event" />{{ event }}</label>
            </fieldset>
          </template>
          <div v-for="(group, index) in parameterGroups" :key="index" class="grid gap-1">
            <div class="flex items-center justify-between">
              {{ group.label }}
              <Button variant="outline" size="sm" @click="group.rows.push({ name: '', type: 'INTEGER' })"><Plus class="size-3" />{{ t("nativeJobs.addArgument") }}</Button>
            </div>
            <div v-for="(row, i) in group.rows" :key="i" class="flex items-center gap-1">
              <Input v-model="row.name" :aria-label="t('sqlParameters.name')" :placeholder="t('sqlParameters.name')" />
              <Input v-model="row.type" :aria-label="t('objects.type')" placeholder="VARCHAR(50)" />
              <Button variant="ghost" size="icon" :aria-label="t('common.delete')" @click="group.rows.splice(i, 1)"><X class="size-4" /></Button>
            </div>
          </div>
          <label class="grid gap-1"
            >AS · DECLARE
            <textarea v-model="draft.declarations" rows="2" class="resize-y rounded-md border bg-background p-2 font-mono" placeholder="DECLARE VARIABLE V_ID INTEGER;" />
          </label>
          <label class="grid gap-1"
            >BEGIN … END
            <textarea v-model="draft.body" rows="4" class="resize-y rounded-md border bg-background p-2 font-mono" spellcheck="false" />
          </label>
        </div>
        <div class="flex min-w-0 flex-col gap-1">
          <span>{{ t("contextMenu.sqlPreview") }}</span>
          <pre v-if="sql" class="min-h-36 flex-1 overflow-auto rounded-md border bg-muted/40 p-3 leading-5 whitespace-pre-wrap break-all">{{ sql }}</pre>
          <p v-else class="text-muted-foreground rounded-md border p-3">{{ t("contextMenu.firebirdWizardInvalid") }}</p>
        </div>
      </div>
      <DialogFooter>
        <Button variant="outline" @click="emit('close')">{{ t("common.cancel") }}</Button>
        <Button :disabled="!sql" @click="sql && emit('confirm', sql)">{{ t("contextMenu.newQuery") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
