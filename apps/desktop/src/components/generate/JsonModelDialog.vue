<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Braces, Copy } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/composables/useToast";
import { copyToClipboard } from "@/lib/common/clipboard";
import { generateJsonModel, JSON_MODEL_FORMATS, type JsonModelFormat } from "@/lib/model/jsonModel";
import { modelRenderer } from "@/lib/model/modelRendererRegistry";

const open = defineModel<boolean>("open");
const { t } = useI18n();
const { toast } = useToast();
const source = ref("");
const className = ref("Root");
const format = ref<JsonModelFormat>("java");
const result = computed(() => (source.value ? generateJsonModel(source.value, className.value, format.value) : null));
const errors = { invalid: "tableToolbox.jsonInvalid", root: "tableToolbox.jsonRoot", limit: "tableToolbox.jsonLimit", emptyJavaKey: "tableToolbox.jsonEmptyJavaKey" };
function loadExample() {
  source.value = JSON.stringify(
    {
      id: 1,
      "display-name": "Ada",
      address: { city: "Shanghai" },
      orders: [
        { id: 101, paid: true },
        { id: 102, paid: null },
      ],
    },
    null,
    2,
  );
}
async function copy() {
  if (!result.value?.code) return;
  try {
    await copyToClipboard(result.value.code);
    toast(t("connection.copied"));
  } catch (reason) {
    toast(t("grid.copyFailed", { message: String(reason) }), 5000);
  }
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="flex max-h-[calc(100vh-2rem)] max-w-5xl flex-col gap-3 overflow-y-auto">
      <DialogHeader>
        <DialogTitle class="flex items-center gap-2"><Braces class="h-4 w-4" />{{ t("tableToolbox.jsonModel") }}</DialogTitle>
      </DialogHeader>
      <div class="flex flex-wrap items-end gap-3">
        <label class="min-w-0 flex-1 space-y-1 text-xs"
          >{{ t("tableToolbox.jsonClass") }}
          <Input v-model="className" maxlength="128" placeholder="Root" />
        </label>
        <label class="flex min-w-0 flex-col gap-1 text-xs"
          >{{ t("modelGeneration.outputFormat") }}
          <select v-model="format" class="h-8 rounded-md border border-input bg-background px-2 text-sm">
            <option v-for="id in JSON_MODEL_FORMATS" :key="id" :value="id">{{ modelRenderer(id)?.label }}</option>
          </select>
        </label>
      </div>
      <div class="grid min-h-0 grid-cols-1 grid-rows-2 gap-3 sm:grid-cols-2 sm:grid-rows-1">
        <div class="flex min-h-0 flex-col gap-1">
          <div class="flex h-7 shrink-0 items-center justify-between gap-2">
            <label for="json-model-input" class="text-xs font-medium">JSON</label>
            <Button v-if="!source" variant="ghost" size="sm" @click="loadExample">{{ t("tableToolbox.jsonExample") }}</Button>
            <Button v-else variant="ghost" size="sm" @click="source = ''">{{ t("common.clear") }}</Button>
          </div>
          <textarea
            id="json-model-input"
            v-model="source"
            :spellcheck="false"
            :placeholder="t('tableToolbox.jsonHint')"
            :aria-invalid="!!result?.error"
            class="h-[28vh] min-h-0 resize-none rounded-md border bg-background p-3 font-mono text-xs leading-relaxed focus-visible:ring-1 focus-visible:ring-ring sm:h-[50vh]"
          />
        </div>
        <div class="flex min-h-0 flex-col gap-1">
          <div class="flex h-7 shrink-0 items-center text-xs font-medium">{{ t("modelGeneration.preview") }}</div>
          <pre class="h-[28vh] min-h-0 select-text overflow-auto rounded-md border bg-muted/30 p-3 font-mono text-xs leading-relaxed sm:h-[50vh]">{{ result?.code }}</pre>
        </div>
      </div>
      <p v-if="result?.error" role="alert" class="text-xs text-destructive">{{ t(errors[result.error]) }}</p>
      <p v-else-if="result?.approximate" role="status" class="text-xs text-muted-foreground">{{ t("tableToolbox.jsonUnknown") }}</p>
      <DialogFooter>
        <Button variant="outline" @click="open = false">{{ t("common.close") }}</Button>
        <Button :disabled="!result?.code" @click="copy"><Copy class="h-4 w-4" />{{ t("modelGeneration.copy") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
