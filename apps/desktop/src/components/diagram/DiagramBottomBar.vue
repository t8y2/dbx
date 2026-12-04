<script setup lang="ts">
import { vAppTooltip } from "@/directives/app-tooltip";
import { ref } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Braces, Copy } from "@lucide/vue";

defineProps<{
  tablesCount: number;
  relationshipsCount: number;
  matchRelationshipCount: number;
  customRelationshipCount: number;
  generatedJoinSql: string;
}>();

const emit = defineEmits<{ (e: "copy-join-sql", onCopied: () => void): void }>();

const { t } = useI18n();
const sqlPopoverOpen = ref(false);
</script>

<template>
  <div class="flex shrink-0 items-center justify-between gap-2 border-t px-2 py-1">
    <Popover v-if="generatedJoinSql.trim()" v-model:open="sqlPopoverOpen">
      <PopoverTrigger as-child>
        <Button variant="ghost" size="sm" class="h-6 shrink-0 gap-1.5 px-2 text-[11px]" v-app-tooltip="t('diagram.relationalSqlQuery')">
          <Braces class="h-3.5 w-3.5" />
          {{ t("diagram.relationalSqlQuery") }}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" class="w-[min(36rem,calc(100vw-2rem))] space-y-2 p-2.5">
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs font-medium">{{ t("diagram.relationalSqlQuery") }}</span>
          <Button variant="outline" size="sm" class="h-7 gap-1.5 px-2 text-xs" @click="emit('copy-join-sql', () => (sqlPopoverOpen = false))">
            <Copy class="h-3.5 w-3.5" />
            {{ t("diagram.copyJoinSql") }}
          </Button>
        </div>
        <pre class="max-h-64 overflow-auto whitespace-pre-wrap wrap-break-word rounded bg-muted p-2 font-mono text-[11px] leading-relaxed">{{ generatedJoinSql }}</pre>
      </PopoverContent>
    </Popover>

    <div class="ml-auto flex min-w-0 items-center justify-end gap-1">
      <Badge variant="secondary" class="h-5 shrink-0 px-1.5 text-[10px]">
        {{ t("diagram.tablesCount", { count: tablesCount }) }}
      </Badge>
      <Badge variant="secondary" class="h-5 shrink-0 px-1.5 text-[10px]">
        {{ t("diagram.relationshipsCount", { count: relationshipsCount }) }}
      </Badge>
      <Badge v-if="matchRelationshipCount > 0" variant="outline" class="h-5 shrink-0 px-1.5 text-[10px]">
        {{ t("diagram.matchRelationshipsCount", { count: matchRelationshipCount }) }}
      </Badge>
      <Badge v-if="customRelationshipCount > 0" variant="outline" class="h-5 shrink-0 px-1.5 text-[10px]">
        {{ t("diagram.customRelationshipsCount", { count: customRelationshipCount }) }}
      </Badge>
    </div>
  </div>
</template>
