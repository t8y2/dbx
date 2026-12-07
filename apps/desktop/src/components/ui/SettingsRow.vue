<script setup lang="ts">
import { Label } from "@/components/ui/label";
import { HelpTooltip } from "@/components/ui/tooltip";

defineProps<{ label: string; description?: string; controlId?: string }>();
</script>

<template>
  <div class="settings-row">
    <div class="settings-row-label">
      <Label :for="controlId">{{ label }}</Label>
      <HelpTooltip v-if="description" :label="label" :description="description" />
    </div>
    <div class="settings-row-control"><slot /></div>
  </div>
</template>

<style scoped>
.settings-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(12rem, 20rem);
  align-items: center;
  gap: 0.5rem 1.5rem;
  min-height: 2.5rem;
  padding: 0.25rem 1rem;
  border-bottom: 1px solid var(--border);
}
.settings-row:last-child {
  border-bottom: 0;
}
.settings-row-label {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-width: 0;
}
.settings-row-label :deep(label) {
  font-size: calc(0.8125rem * var(--dbx-text-scale, 1));
  line-height: 1.25rem;
}
.settings-row-control {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.5rem;
  min-width: 0;
}
.settings-row-control :deep([data-slot="select-trigger"]),
.settings-row-control :deep([data-slot="popover-trigger"]) {
  min-width: 0;
  width: 100%;
  max-width: 100%;
}
.settings-row-control :deep([data-slot="switch"]) {
  flex-shrink: 0;
}
@container (max-width: 32rem) {
  .settings-row {
    grid-template-columns: minmax(0, 1fr) minmax(8rem, 1fr);
    gap: 0.5rem;
    padding: 0.5rem;
  }
}
@container (max-width: 22rem) {
  .settings-row {
    grid-template-columns: minmax(0, 1fr);
  }
  .settings-row-control {
    justify-content: flex-start;
  }
}
</style>
