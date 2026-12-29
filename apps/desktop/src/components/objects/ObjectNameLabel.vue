<script setup lang="ts">
import { computed } from "vue";
import type { SidebarHighlightMatcher } from "@/lib/sidebar/sidebarSearch";
import { buildHighlightSegments } from "@/lib/sidebar/sidebarSearchHighlight";
import { objectBrowserNameTooltip, type ObjectBrowserRow } from "@/lib/table/objectBrowserRows";

// The name column of the object browser. MySQL-family quoted identifiers may keep
// leading/trailing spaces, and ` orders` is a different table from `orders`
// (#14905), so those bytes get a visible marker instead of being trimmed away.
const props = defineProps<{ row: Pick<ObjectBrowserRow, "name" | "displayName" | "nameSpaces">; highlight?: SidebarHighlightMatcher }>();
const highlightSegments = computed(() => {
  if (!props.highlight) return null;
  const { name, displayName, nameSpaces } = props.row;
  const ranges = props.highlight(name);
  const offset = nameSpaces?.leading ? name.length - name.trimStart().length : 0;
  return buildHighlightSegments(
    displayName,
    ranges.map(([start, end]) => [start - offset, end - offset]),
  );
});
</script>

<template>
  <span class="min-w-0" :title="objectBrowserNameTooltip(row)">
    <span v-if="row.nameSpaces?.leading" data-object-name-leading-space class="mr-0.5 inline-flex h-3.5 shrink-0 items-center rounded-sm bg-muted px-0.5 align-middle text-[10px] leading-none text-muted-foreground" aria-hidden="true">␣</span
    ><template v-if="highlightSegments"
      ><template v-for="(segment, index) in highlightSegments" :key="index"
        ><mark v-if="segment.matched" class="rounded-sm bg-primary/15 text-inherit">{{ segment.text }}</mark
        ><template v-else>{{ segment.text }}</template></template
      ></template
    ><template v-else>{{ row.displayName }}</template
    ><span v-if="row.nameSpaces?.trailing" data-object-name-trailing-space class="ml-0.5 inline-flex h-3.5 shrink-0 items-center rounded-sm bg-muted px-0.5 align-middle text-[10px] leading-none text-muted-foreground" aria-hidden="true">␣</span>
  </span>
</template>
