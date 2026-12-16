<script setup lang="ts">
import { objectIcons, type ObjectIconKind } from "./objectIcons";

defineProps<{ kind: ObjectIconKind }>();
</script>

<template>
  <component :is="objectIcons[kind].icon" class="size-3.5 shrink-0" :class="objectIcons[kind].colorClass" aria-hidden="true" />
</template>
