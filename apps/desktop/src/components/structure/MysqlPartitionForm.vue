<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { hashed, newItem, strategy, tuple, type Atom, type Definition, type Edit, type Method, type Strategy } from "@/lib/table/mysqlPartition";
const { t } = useI18n();
const edit = defineModel<Edit>({ required: true });
defineProps<{ columns: { name: string; dataType: string }[] }>();
function binaryBoundary(method: Method, dataType: string) {
  return method.endsWith("_columns") && /^\s*(?:var)?binary\b/i.test(dataType);
}
const def = computed(() => edit.value.definition);
const full = computed(() => ["create", "enable", "repartition"].includes(edit.value.kind));
const methods: Method[] = ["range_columns", "list_columns", "range", "list", "hash", "key"];
const keys = computed(() => (def.value.subpartition ? [def.value.strategy, def.value.subpartition] : [def.value.strategy]));
function changeMethod(index: number, event: Event) {
  const method = (event.target as HTMLSelectElement).value as Method;
  if (index) {
    def.value.subpartition = strategy(method);
    return;
  }
  const key = strategy(method);
  const next: Definition = { strategy: key, items: hashed(method) ? [] : [newItem(key)], count: hashed(method) ? 4 : null };
  edit.value.definition = next;
}
function updateColumns(s: Strategy, index: number, event?: Event) {
  if (event) {
    const name = (event.target as HTMLSelectElement).value;
    if (!name || s.columns.includes(name)) return;
    s.columns.push(name);
    (event.target as HTMLSelectElement).value = "";
  } else s.columns.splice(index, 1);
  if (s === def.value.strategy && !hashed(s.method))
    for (const item of def.value.items)
      item.values = item.values.map((row) => {
        if (!event) row.splice(index, 1);
        return tuple(s).map((v, i) => row[i] ?? v);
      });
}
function setAtom(row: Atom[], index: number, event: Event) {
  const kind = (event.target as HTMLSelectElement).value as Atom["kind"];
  row[index] = kind === "integer" || kind === "text" ? { kind, value: "" } : { kind };
}
function subToggle() {
  if (def.value.subpartition) {
    def.value.subpartition = null;
    def.value.subpartitionCount = null;
    for (const i of def.value.items) i.children = [];
  } else {
    def.value.subpartition = strategy("hash");
    def.value.subpartitionCount = 2;
  }
}
function insert(at: number) {
  const item = newItem(def.value.strategy);
  if (def.value.items.some((i) => i.children.length)) item.children = Array.from({ length: Math.min(8192, def.value.subpartitionCount ?? 0) }, () => ({ name: "", comment: "" }));
  def.value.items.splice(at, 0, item);
}
</script>
<template>
  <template v-if="full">
    <div v-for="(key, k) in keys" :key="k" class="grid gap-2 rounded-md border p-3">
      <div class="flex flex-wrap items-center gap-2">
        <label
          >{{ t(k ? "structureEditor.partitionSubPartitionBadge" : "structureEditor.partitionKind") }}
          <select :value="key.method" @change="changeMethod(k, $event)">
            <option v-for="m in methods.filter((m) => !k || hashed(m))" :key="m" :value="m">{{ m.replace("_", " ").toUpperCase() }}</option>
          </select></label
        >
        <label v-if="hashed(key.method)"><input v-model="key.linear" type="checkbox" /> LINEAR</label>
        <label v-if="key.method === 'key'"
          >ALGORITHM
          <select v-model="key.algorithm">
            <option :value="null">—</option>
            <option :value="1">1</option>
            <option :value="2">2</option>
          </select></label
        >
        <label v-if="k">{{ t("structureEditor.partitionCount") }} <input v-model.number="def.subpartitionCount" type="number" min="1" max="8192" /></label>
      </div>
      <div v-if="key.method === 'key' || key.method.endsWith('_columns')" class="flex flex-wrap gap-2">
        <button v-for="(col, n) in key.columns" :key="col" type="button" @click="updateColumns(key, n)">{{ n + 1 }} · {{ col }} ×</button>
        <select :aria-label="t('structureEditor.partitionKeyColumns')" @change="updateColumns(key, 0, $event)">
          <option value="">+ {{ t("structureEditor.partitionKeyColumns") }}</option>
          <option v-for="col in columns" :key="col.name" :disabled="key.columns.includes(col.name) || binaryBoundary(key.method, col.dataType)" :value="col.name">{{ col.name }}{{ binaryBoundary(key.method, col.dataType) ? ` (${col.dataType})` : "" }}</option>
        </select>
        <span v-if="key.method === 'key' && !key.columns.length">KEY()</span>
      </div>
      <label v-else>{{ t("mysqlPartition.expression") }} <input v-model="key.expression" class="w-full font-mono" placeholder="YEAR(created_at)" /></label>
    </div>
    <label v-if="!hashed(def.strategy.method)"><input :checked="!!def.subpartition" type="checkbox" @change="subToggle" /> {{ t("structureEditor.partitionSubPartitionBadge") }}</label>
  </template>
  <label v-if="edit.kind === 'resize' || (full && hashed(def.strategy.method))">{{ t("structureEditor.partitionCount") }} <input v-model.number="def.count" type="number" min="1" max="8192" /></label>
  <template v-if="full || edit.kind === 'add' || edit.kind === 'reorganize'">
    <section v-for="(item, i) in def.items" :key="i" class="grid gap-2 rounded-md border p-3">
      <div class="flex flex-wrap items-center gap-2">
        <span>{{ i + 1 }}</span
        ><input v-model="item.name" :aria-label="t('structureEditor.partitionName')" :placeholder="t('structureEditor.partitionName')" /><input
          v-if="!item.children.length || item.comment"
          v-model="item.comment"
          :placeholder="t('mysqlPartition.comment')"
          :aria-label="t('mysqlPartition.comment')"
        /><button type="button" :title="t('structureEditor.partitionAdd')" @click="insert(i)">＋ ↑</button><button type="button" :title="t('structureEditor.partitionRemoveOperation')" @click="def.items.splice(i, 1)">×</button>
      </div>
      <span v-if="item.values.length">{{ t(def.strategy.method.startsWith("range") ? "structureEditor.partitionBoundLessThan" : "structureEditor.partitionBoundValues") }}</span>
      <div v-for="(row, r) in item.values" :key="r" class="flex flex-wrap gap-2">
        <label v-for="(atom, a) in row" :key="a"
          >{{ def.strategy.columns[a] }}
          <select :value="atom.kind" :aria-label="t('structureEditor.partitionBoundKind')" @change="setAtom(row, a, $event)">
            <option value="integer">INT</option>
            <option v-if="def.strategy.method.endsWith('_columns')" value="text">TEXT / DATE</option>
            <option v-if="def.strategy.method.startsWith('range')" value="maxValue">MAXVALUE</option>
            <option v-else value="null">NULL</option>
          </select>
          <input v-if="'value' in atom" v-model="atom.value" :aria-label="t('structureEditor.partitionBoundValues')" class="font-mono" />
        </label>
        <button v-if="item.values.length > 1" type="button" @click="item.values.splice(r, 1)">−</button>
      </div>
      <button v-if="def.strategy.method.startsWith('list')" type="button" @click="item.values.push(tuple(def.strategy))">＋ {{ t("structureEditor.partitionBoundValues") }}</button>
      <template v-if="def.subpartition">
        <div v-for="(child, j) in item.children" :key="j" class="flex flex-wrap gap-2 pl-4">
          <input v-model="child.name" :placeholder="t('structureEditor.partitionSubPartitionBadge')" /><input v-model="child.comment" :placeholder="t('mysqlPartition.comment')" /><button type="button" @click="item.children.splice(j, 1)">×</button>
        </div>
        <button type="button" @click="item.children.push({ name: '', comment: '' })">＋ {{ t("structureEditor.partitionSubPartitionBadge") }}</button>
      </template>
    </section>
    <button type="button" @click="insert(def.items.length)">＋ {{ t("structureEditor.partitionAdd") }}</button>
  </template>
</template>
