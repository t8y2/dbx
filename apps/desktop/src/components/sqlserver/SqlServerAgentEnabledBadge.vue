<script setup lang="ts">
import { useI18n } from "vue-i18n";
import { Badge } from "@/components/ui/badge";

defineProps<{ enabled: boolean }>();
const { t } = useI18n();
</script>

<template>
  <Badge variant="outline" class="h-5 shrink-0 gap-1 rounded-full px-1.5 text-[10px] font-normal" :class="enabled ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' : 'border-border bg-muted/60 text-muted-foreground'">
    <span class="h-1.5 w-1.5 shrink-0 rounded-full" :class="enabled ? 'bg-emerald-500' : 'bg-muted-foreground/50'" aria-hidden="true" />
    {{ t(enabled ? "sqlServerAgent.enabled" : "sqlServerAgent.disabled") }}
  </Badge>
</template>
