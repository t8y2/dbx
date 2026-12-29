<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Plus, Trash2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { isElasticsearchIndexRequestName } from "@/lib/sidebar/elasticsearchIndexActions";

defineProps<{ connectionName: string }>();
const emit = defineEmits<{ close: []; preview: [index: string, request: string] }>();
const { t } = useI18n();
const name = ref("");
const shards = ref(1);
const replicas = ref(1);
const fieldTypes = ["keyword", "text", "integer", "long", "float", "double", "boolean", "date", "ip", "geo_point", "object", "nested"];
let nextField = 0;
const fields = ref<{ id: number; name: string; type: string }[]>([]);
const validName = computed(() => isElasticsearchIndexRequestName(name.value));
const names = computed(() => fields.value.map((field) => field.name.trim()));
const duplicate = computed(() => new Set(names.value).size !== names.value.length);
const valid = computed(() => validName.value && Number.isSafeInteger(shards.value) && shards.value > 0 && Number.isSafeInteger(replicas.value) && replicas.value >= 0 && names.value.every(Boolean) && !duplicate.value);

function preview() {
  if (!valid.value) return;
  const body = {
    settings: { number_of_shards: shards.value, number_of_replicas: replicas.value },
    ...(fields.value.length && { mappings: { properties: Object.fromEntries(fields.value.map((field) => [field.name.trim(), { type: field.type }])) } }),
  };
  emit("preview", name.value, `PUT /${name.value}\n${JSON.stringify(body, null, 2)}`);
}
</script>

<template>
  <Dialog open @update:open="!$event && emit('close')">
    <DialogContent class="max-h-[90vh] overflow-y-auto sm:max-w-[520px]">
      <DialogHeader>
        <DialogTitle class="break-all">{{ t("contextMenu.elasticsearchCreateIndex") }} · {{ connectionName }}</DialogTitle>
        <DialogDescription>{{ t("contextMenu.elasticsearchRequestHint") }}</DialogDescription>
      </DialogHeader>
      <form class="grid min-w-0 gap-4 text-sm" @submit.prevent="preview">
        <label class="grid gap-1.5"
          >{{ t("diagram.indexName") }}
          <Input v-model="name" placeholder="orders-2026" :aria-invalid="!!name && !validName" required />
          <span v-if="name && !validName" class="text-xs text-destructive">{{ t("contextMenu.elasticsearchIndexNameHint") }}</span>
        </label>
        <div class="grid grid-cols-2 gap-3">
          <label class="grid gap-1.5"
            >{{ t("contextMenu.elasticsearchShards") }}
            <Input v-model="shards" type="number" required min="1" />
          </label>
          <label class="grid gap-1.5"
            >{{ t("contextMenu.elasticsearchReplicas") }}
            <Input v-model="replicas" type="number" required min="0" />
          </label>
        </div>
        <div class="grid min-w-0 gap-2">
          <div class="flex items-center justify-between gap-2">
            <span>Mapping · ES 7+</span>
            <Button type="button" variant="outline" size="sm" @click="fields.push({ id: nextField++, name: '', type: 'keyword' })"> <Plus class="size-3.5" />{{ t("diagram.addField") }} </Button>
          </div>
          <div v-for="(field, i) in fields" :key="field.id" class="flex min-w-0 items-center gap-2">
            <Input v-model="field.name" required class="flex-1" :aria-label="t('structureEditor.columnName')" :placeholder="t('structureEditor.columnName')" />
            <Select v-model="field.type">
              <SelectTrigger class="w-32" :aria-label="t('grid.columnType')"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem v-for="type in fieldTypes" :key="type" :value="type">{{ type }}</SelectItem>
              </SelectContent>
            </Select>
            <Button type="button" variant="ghost" size="icon" :aria-label="t('common.remove')" @click="fields.splice(i, 1)"><Trash2 class="size-4" /></Button>
          </div>
          <span v-if="duplicate" class="text-xs text-destructive">{{ t("contextMenu.elasticsearchDuplicateField") }}</span>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" @click="emit('close')">{{ t("common.cancel") }}</Button>
          <Button type="submit" :disabled="!valid">{{ t("contextMenu.openInSqlEditor") }}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>
