<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowUpRight } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { ReferencingTarget } from "@/lib/dataGrid/dataGridReferencingRows";

const { t } = useI18n();
const props = defineProps<{ source: string; load: () => Promise<ReferencingTarget[]> }>();
const emit = defineEmits<{ close: []; select: [target: ReferencingTarget] }>();
const search = ref("");
const targets = shallowRef<ReferencingTarget[]>();
const error = ref("");

const filtered = computed(() => {
  const term = search.value.trim().toLowerCase();
  return targets.value?.filter((item) => [`${item.schema}.${item.table}`, item.constraint, ...item.columns.map((pair) => pair.child)].join(" ").toLowerCase().includes(term));
});

async function load() {
  error.value = "";
  try {
    targets.value = await props.load();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}

onMounted(load);
</script>

<template>
  <Dialog :open="true" @update:open="emit('close')">
    <DialogContent class="sm:max-w-[480px]">
      <DialogHeader>
        <DialogTitle>{{ t("grid.referencingRows") }}</DialogTitle>
        <DialogDescription class="break-all">{{ source }}</DialogDescription>
      </DialogHeader>
      <div v-if="error" role="alert" class="space-y-2">
        <p class="break-words text-sm text-destructive">{{ error }}</p>
        <Button size="sm" variant="outline" @click="load">{{ t("common.retry") }}</Button>
      </div>
      <p v-else-if="!targets" role="status" class="text-sm text-muted-foreground">{{ t("common.loading") }}</p>
      <template v-else>
        <Input v-if="targets.length" v-model="search" :placeholder="t('grid.search')" :aria-label="t('grid.search')" />
        <div v-if="filtered?.length" class="max-h-[50vh] overflow-y-auto">
          <button v-for="target in filtered" :key="JSON.stringify([target.schema, target.table, target.constraint])" type="button" class="flex w-full items-center gap-2 rounded-md p-2 text-left hover:bg-accent focus-visible:bg-accent" @click="emit('select', target)">
            <span class="min-w-0 flex-1 break-all">
              <span class="block text-sm font-medium">{{ target.schema }}.{{ target.table }} ({{ target.columns.map((pair) => pair.child).join(", ") }})</span>
              <span class="block text-xs text-muted-foreground">{{ target.constraint }}</span>
            </span>
            <ArrowUpRight class="size-4 shrink-0 text-muted-foreground" />
          </button>
        </div>
        <p v-else role="status" class="text-sm text-muted-foreground">{{ targets.length ? t("common.noResults") : t("grid.noReferencingKeys") }}</p>
      </template>
    </DialogContent>
  </Dialog>
</template>
