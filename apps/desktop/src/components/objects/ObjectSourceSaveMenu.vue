<script setup lang="ts">
import { useI18n } from "vue-i18n";
import { BookMarked, ChevronDown, FileDown } from "@lucide/vue";
import { Button, type ButtonVariants } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

withDefaults(
  defineProps<{
    disabled?: boolean;
    showLibrary?: boolean;
    showMysqlReplacement?: boolean;
    variant?: ButtonVariants["variant"];
    size?: ButtonVariants["size"];
    align?: "start" | "center" | "end";
    triggerClass?: string;
    iconClass?: string;
    iconOnly?: boolean;
  }>(),
  {
    disabled: false,
    showLibrary: true,
    variant: "ghost",
    size: "sm",
    align: "start",
    triggerClass: "",
    iconClass: "h-3.5 w-3.5",
    iconOnly: false,
  },
);

const emit = defineEmits<{
  saveLocal: [replaceRoutine?: boolean];
  saveLibrary: [];
}>();

const { t } = useI18n();
</script>

<template>
  <DropdownMenu>
    <DropdownMenuTrigger as-child>
      <Button :variant="variant" :size="size" :class="triggerClass" data-test="object-source-save-to" :disabled="disabled" :title="t('savedSql.saveTo')" :aria-label="t('savedSql.saveTo')">
        <FileDown :class="iconClass" />
        <span v-if="!iconOnly">{{ t("savedSql.saveTo") }}</span>
        <ChevronDown class="h-3 w-3 opacity-70" />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent :align="align" class="min-w-36">
      <DropdownMenuItem data-test="object-source-save-local" :disabled="disabled" @select="emit('saveLocal')">
        <FileDown class="h-3.5 w-3.5" />
        {{ t("savedSql.localFile") }}
      </DropdownMenuItem>
      <DropdownMenuItem v-if="showMysqlReplacement" data-test="object-source-save-mysql-replacement" :disabled="disabled" @select="emit('saveLocal', true)">
        <FileDown class="h-3.5 w-3.5" />
        {{ t("savedSql.mysqlReplacementScript") }}
      </DropdownMenuItem>
      <DropdownMenuItem v-if="showLibrary" data-test="object-source-save-library" :disabled="disabled" @select="emit('saveLibrary')">
        <BookMarked class="h-3.5 w-3.5" />
        {{ t("savedSql.sqlLibrary") }}
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
