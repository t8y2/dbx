<script setup lang="ts">
import type { TabsListProps } from "reka-ui";
import type { HTMLAttributes } from "vue";
import type { TabsListVariants } from ".";
import { reactiveOmit } from "@vueuse/core";
import { TabsList } from "reka-ui";
import { cn } from "@/lib/common/utils";
import { tabsListVariants } from ".";

const props = withDefaults(
  defineProps<
    TabsListProps & {
      class?: HTMLAttributes["class"];
      variant?: TabsListVariants["variant"];
    }
  >(),
  {
    variant: "default",
  },
);

const delegatedProps = reactiveOmit(props, "class", "variant");

// Chromium focuses a <button> on any mouse button's mousedown, reka's
// roving-focus item handles every button, and TabsTrigger activates on focus —
// so a right-click used to switch tabs (#15930). Cancelling the mousedown's
// default action suppresses that programmatic focus; the contextmenu event
// still fires, and primary-button behavior is untouched.
function preventNonPrimaryMousedown(event: MouseEvent) {
  if (event.button !== 0) event.preventDefault();
}
</script>

<template>
  <TabsList data-slot="tabs-list" :data-variant="variant" v-bind="delegatedProps" :class="cn(tabsListVariants({ variant }), props.class)" @mousedown="preventNonPrimaryMousedown">
    <slot />
  </TabsList>
</template>
