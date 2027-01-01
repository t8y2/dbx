<script setup lang="ts">
import { computed, ref } from "vue";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { RefreshCw } from "@lucide/vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { createColumnGenerator, type ColumnGenerateConfig, type GeneratorParams } from "@/lib/dataGrid/dataGenerate";
import { useI18n } from "vue-i18n";

const props = defineProps<{ params: GeneratorParams; config: ColumnGenerateConfig; connectionId?: string }>();
const store = useConnectionStore();

const { t } = useI18n();

const previewKey = ref(0);
const previewVal = computed(() => {
  void previewKey.value;
  const databaseType = effectiveDatabaseTypeForConnection(store.getConfig(props.connectionId ?? ""));
  return createColumnGenerator(props.config, databaseType)(0);
});

function refresh() {
  previewKey.value++;
}
</script>

<template>
  <div class="space-y-3">
    <div class="rounded-md border bg-muted/10 p-3">
      <div class="grid grid-cols-[80px_1fr] items-center gap-2 text-xs">
        <Label class="text-muted-foreground">{{ t("dataGenerate.charCount") }}</Label>
        <div class="flex items-center gap-2">
          <Input v-model.number="params.minLength" type="number" min="1" placeholder="50" class="h-7 w-20 text-xs" />
          <span class="text-muted-foreground">-</span>
          <Input v-model.number="params.maxLength" type="number" min="1" placeholder="500" class="h-7 w-20 text-xs" />
        </div>
      </div>
      <label class="mt-2 flex items-center gap-2 text-xs">
        <input v-model="params.digitsOnly" type="checkbox" class="h-3.5 w-3.5 accent-primary" />
        {{ t("dataGenerate.digitsOnly") }}
      </label>
    </div>

    <div class="rounded-md border bg-muted/10 p-3">
      <div class="flex items-start gap-2 text-xs">
        <span class="text-muted-foreground shrink-0 mt-0.5">{{ t("dataGenerate.preview") }}</span>
        <p :key="previewKey" class="font-mono text-xs leading-relaxed break-all">{{ previewVal }}</p>
        <Button variant="ghost" size="icon" class="h-5 w-5 ml-auto shrink-0 mt-0.5" @click="refresh">
          <RefreshCw class="h-3 w-3" />
        </Button>
      </div>
    </div>
  </div>
</template>
