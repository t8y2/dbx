<script setup lang="ts">
import { useI18n } from "vue-i18n";
import type { PlDebugParam } from "@/lib/backend/pl-debug-tauri";
import type { PlDebugInspectResult } from "@/lib/debug/plDebugProtocol";
import { canonicalPlDebugScalarType, compositeArgumentShape } from "@/lib/debug/plDebugComposite";
import PlDebugCompositeEditor from "@/components/debug/PlDebugCompositeEditor.vue";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";

const props = defineProps<{ candidate: NonNullable<PlDebugInspectResult["targetPreview"]>["candidates"][number]; params: PlDebugParam[]; disabled: boolean }>();
const { t } = useI18n();
function setText(param: PlDebugParam, value: string) {
  param.value = value || null;
  param.inputState = value ? "value" : "null";
}
function simpleInput(param: PlDebugParam) {
  return !["PL/SQL BOOLEAN", "CLOB", "NCLOB", "BLOB", "RAW"].includes(canonicalPlDebugScalarType(param.type)) && (!param.typedValue || !["record", "collection", "object", "timestamp_tz", "timestamp_ltz"].includes(param.typedValue.kind));
}
function editDefinedValue(param: PlDebugParam) {
  param.inputState = "value";
  param.value = null;
}
</script>

<template>
  <fieldset :disabled="disabled" class="routine-parameter-inputs min-w-0">
    <table class="w-full table-fixed text-xs">
      <colgroup>
        <col class="w-[22%]" />
        <col class="w-24" />
        <col class="w-[22%]" />
        <col />
      </colgroup>
      <thead class="border-b text-left text-muted-foreground">
        <tr>
          <th class="px-2 py-2 font-normal">{{ t("plDebug.outcome.name") }}</th>
          <th class="px-2 py-2 font-normal">{{ t("contextMenu.parameterMode") }}</th>
          <th class="px-2 py-2 font-normal">{{ t("plDebug.outcome.type") }}</th>
          <th class="px-2 py-2 font-normal">{{ t("plDebug.outcome.value") }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="(param, index) in params" :key="`${candidate.signature.subprogramId}:${index}`" class="border-b align-top">
          <td class="break-all px-2 py-2 dbx-editor-font-family">{{ param.name }}</td>
          <td class="whitespace-nowrap px-2 py-2 dbx-editor-font-family">{{ param.mode }}</td>
          <td class="break-words px-2 py-2 dbx-editor-font-family">{{ param.type }}</td>
          <td class="space-y-1 px-2 py-1">
            <span v-if="param.mode === 'OUT'" class="text-muted-foreground">—</span>
            <Input
              v-else-if="simpleInput(param)"
              :model-value="param.inputState === 'null' ? '' : (param.value ?? '')"
              :aria-label="param.name"
              :title="param.inputState === 'default' ? candidate.parameters[index]?.defaultExpressionError : undefined"
              :placeholder="param.inputState === 'default' && candidate.parameters[index]?.defaultExpression === undefined ? t('plDebug.start.metadataUnavailable') : param.type === 'DATE' ? 'NULL · YYYY-MM-DDTHH:mm:ss' : param.type === 'TIMESTAMP' ? 'NULL · YYYY-MM-DDTHH:mm:ss.fffffffff' : 'NULL'"
              class="h-8 w-full dbx-editor-font-family text-xs"
              @update:model-value="setText(param, String($event))"
            />
            <template v-else-if="param.inputState === 'default' && param.type !== 'PL/SQL BOOLEAN'">
              <Input
                :model-value="param.value ?? ''"
                :aria-label="param.name"
                :placeholder="candidate.parameters[index]?.defaultExpression === undefined ? t('plDebug.start.metadataUnavailable') : 'NULL'"
                :title="candidate.parameters[index]?.defaultExpressionError"
                readonly
                class="h-8 dbx-editor-font-family text-xs"
              />
              <Button variant="ghost" size="sm" @click="editDefinedValue(param)">{{ t("common.edit") }}</Button>
            </template>
            <template v-else>
              <select
                v-if="param.type !== 'PL/SQL BOOLEAN' && !compositeArgumentShape(candidate.signature, candidate.parameters[index])?.reference"
                :value="param.inputState"
                :aria-label="`${param.name}: ${t('plDebug.start.inputState')}`"
                class="h-7 w-full rounded border bg-background px-1"
                @change="param.inputState = ($event.target as HTMLSelectElement).value as 'value' | 'null'"
              >
                <option value="value">{{ t("plDebug.start.textValue") }}</option>
                <option v-if="!compositeArgumentShape(candidate.signature, candidate.parameters[index])?.reference" value="null">NULL</option>
              </select>
              <template v-if="param.inputState === 'value' || param.type === 'PL/SQL BOOLEAN'">
                <PlDebugCompositeEditor
                  v-if="param.typedValue && ['record', 'collection', 'object'].includes(param.typedValue.kind)"
                  :signature="candidate.signature"
                  :constructor-definitions="candidate.constructorParameterDefinitions"
                  :shape="compositeArgumentShape(candidate.signature, candidate.parameters[index])!"
                  :model-value="param.typedValue"
                  :disabled="disabled"
                  :label="param.name"
                  @update:model-value="param.typedValue = $event as typeof param.typedValue"
                />
                <select
                  v-else-if="param.type === 'PL/SQL BOOLEAN'"
                  :value="param.inputState === 'null' ? '' : param.inputState === 'default' && candidate.parameters[index]?.defaultExpression === undefined ? '__unavailable__' : (param.value ?? '')"
                  :aria-label="param.name"
                  class="h-8 w-full rounded border bg-background px-1"
                  @change="setText(param, ($event.target as HTMLSelectElement).value)"
                >
                  <option v-if="param.inputState === 'default' && candidate.parameters[index]?.defaultExpression === undefined" value="__unavailable__" disabled>{{ t("plDebug.start.metadataUnavailable") }}</option>
                  <option v-else-if="param.inputState === 'default' && param.value != null && !['true', 'false'].includes(param.value)" :value="param.value">{{ param.value }}</option>
                  <option value="">NULL</option>
                  <option value="false">FALSE</option>
                  <option value="true">TRUE</option>
                </select>
                <div v-else-if="param.typedValue?.kind === 'timestamp_tz' && param.typedValue.value" class="grid gap-1">
                  <Input v-model="param.typedValue.value.local" :aria-label="`${param.name}: ${t('plDebug.start.localTime')}`" class="h-8 dbx-editor-font-family text-xs" /><Input
                    v-model="param.typedValue.value.offset"
                    :aria-label="`${param.name}: ${t('plDebug.start.utcOffset')}`"
                    class="h-8 dbx-editor-font-family text-xs"
                  /><Input :model-value="param.typedValue.value.region ?? ''" :aria-label="`${param.name}: ${t('plDebug.start.optionalRegion')}`" class="h-8 dbx-editor-font-family text-xs" @update:model-value="param.typedValue.value.region = String($event) || null" />
                </div>
                <Input v-else-if="param.typedValue?.kind === 'timestamp_ltz' && param.typedValue.value" v-model="param.typedValue.value.instant" :aria-label="param.name" class="h-8 dbx-editor-font-family text-xs" />
                <textarea
                  v-else-if="['CLOB', 'NCLOB', 'BLOB', 'RAW'].includes(param.type)"
                  :value="param.value ?? ''"
                  :aria-label="param.name"
                  :placeholder="['BLOB', 'RAW'].includes(param.type) ? 'Base64' : ''"
                  class="min-h-16 w-full resize-y rounded border bg-background p-2 dbx-editor-font-family text-xs"
                  @input="param.value = ($event.target as HTMLTextAreaElement).value"
                />
                <Input
                  v-else
                  :model-value="param.value ?? ''"
                  :aria-label="param.name"
                  :placeholder="param.type === 'BINARY_FLOAT' ? 'IEEE 754 hex: 3F800000' : param.type === 'BINARY_DOUBLE' ? 'IEEE 754 hex: 3FF0000000000000' : param.type === 'DATE' ? 'YYYY-MM-DDTHH:mm:ss' : param.type === 'TIMESTAMP' ? 'YYYY-MM-DDTHH:mm:ss.fffffffff' : ''"
                  class="h-8 dbx-editor-font-family text-xs"
                  @update:model-value="param.value = String($event)"
                />
              </template>
            </template>
          </td>
        </tr>
        <tr v-if="!params.length">
          <td colspan="4" class="p-3 text-center text-muted-foreground">{{ t("plDebug.params.empty") }}</td>
        </tr>
      </tbody>
    </table>
  </fieldset>
</template>

<style scoped>
.routine-parameter-inputs :deep(input:not([type="checkbox"])),
.routine-parameter-inputs :deep(textarea),
.routine-parameter-inputs :deep(select) {
  font-size: calc(14px * var(--dbx-text-scale, 1));
  line-height: 20px;
}
</style>
