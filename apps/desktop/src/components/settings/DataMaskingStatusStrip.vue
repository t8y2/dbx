<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowRight, Shield, ShieldOff } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { normalizeDataMaskingPolicy, resolveChannelMaskingProfile, type DataMaskingChannel, type DataMaskingPolicy } from "@/lib/mcp/mcpMasking";

const props = withDefaults(
  defineProps<{
    masking?: Partial<DataMaskingPolicy> | null;
    channel: DataMaskingChannel;
    hasUnsaved?: boolean;
  }>(),
  {
    masking: undefined,
    hasUnsaved: false,
  },
);

const emit = defineEmits<{
  navigate: [channel: DataMaskingChannel];
}>();

const { t } = useI18n();

const policy = computed(() => normalizeDataMaskingPolicy(props.masking));
const channelProfile = computed(() => resolveChannelMaskingProfile(policy.value, props.channel));
const activeHere = computed(() => channelProfile.value.enabled);
const builtinCount = computed(() => channelProfile.value.builtinRules.filter((rule) => rule.enabled).length);
const customCount = computed(() => channelProfile.value.customRules.filter((rule) => rule.enabled).length);

const statusText = computed(() => {
  const isSplit = policy.value.channelMode === "per_channel";
  if (!activeHere.value) {
    if (isSplit) {
      return t(props.channel === "mcp" ? "settings.mcpMasking.statusStripSplitInactiveMcp" : "settings.mcpMasking.statusStripSplitInactiveAi");
    }
    return t(props.channel === "mcp" ? "settings.mcpMasking.statusStripInactiveMcp" : "settings.mcpMasking.statusStripInactiveAi");
  }
  const counts = { builtin: builtinCount.value, custom: customCount.value };
  if (isSplit) {
    return t(props.channel === "mcp" ? "settings.mcpMasking.statusStripSplitActiveMcp" : "settings.mcpMasking.statusStripSplitActiveAi", counts);
  }
  if (policy.value.applyToMcp && policy.value.applyToAiChat) {
    return t("settings.mcpMasking.statusStripActiveBoth", counts);
  }
  return t(props.channel === "mcp" ? "settings.mcpMasking.statusStripActiveMcpOnly" : "settings.mcpMasking.statusStripActiveAiOnly", counts);
});
</script>

<template>
  <div class="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs transition-colors" :class="activeHere ? 'border-primary/25 bg-primary/[0.04]' : 'border-border/80 bg-muted/25'" :data-data-masking-status-strip="channel">
    <div class="flex min-w-0 items-center gap-2">
      <Shield v-if="activeHere" class="size-3.5 shrink-0 text-primary" />
      <ShieldOff v-else class="size-3.5 shrink-0 text-muted-foreground" />
      <span class="min-w-0 truncate" :class="activeHere ? 'text-foreground' : 'text-muted-foreground'">
        <span class="font-medium">{{ t("settings.dataMaskingTab") }}</span
        ><span class="mx-1 text-muted-foreground">·</span>{{ statusText }}
      </span>
      <span v-if="hasUnsaved" class="inline-flex shrink-0 items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-200" data-data-masking-status-strip-unsaved>
        <span class="size-1.5 rounded-full bg-amber-500" />
        <span>{{ t("settings.mcpMasking.unsavedBadge") }}</span>
      </span>
    </div>
    <Button type="button" variant="ghost" size="sm" class="h-6 shrink-0 gap-1 px-2 text-xs text-primary hover:text-primary" data-data-masking-status-strip-goto @click="emit('navigate', channel)">
      <span>{{ t("settings.mcpMasking.statusStripGoConfigure") }}</span>
      <ArrowRight class="size-3" />
    </Button>
  </div>
</template>
