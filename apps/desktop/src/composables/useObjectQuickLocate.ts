import { computed, ref, watch, type Ref } from "vue";
import { createSidebarLabelMatcher } from "@/lib/sidebar/sidebarSearch";

export function useObjectQuickLocate(items: Readonly<Ref<readonly { id: string; name: string }[]>>, locate: (id: string) => void) {
  const active = ref(false);
  const query = ref("");
  const matchIndex = ref(0);
  const matches = computed(() => {
    const text = query.value.trim();
    if (!active.value || !text) return [];
    const match = createSidebarLabelMatcher(text, { matchMode: "fuzzy" });
    return items.value.filter((item) => match(item.name));
  });
  const status = computed(() => (query.value.trim() ? (matches.value.length ? `${matchIndex.value + 1}/${matches.value.length}` : "0/0") : ""));
  const title = "Alt+L · ↑/↓";

  watch([query, matches], () => {
    matchIndex.value = 0;
    const first = matches.value[0];
    if (first) locate(first.id);
  });

  function stop() {
    active.value = false;
    query.value = "";
  }

  function toggle() {
    if (active.value) stop();
    else active.value = true;
  }

  function onKeydown(event: KeyboardEvent): boolean {
    if (event.isComposing) return false;
    if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.code === "KeyL") {
      if (!event.repeat) toggle();
    } else if (!active.value) {
      return false;
    } else if (event.key === "Escape" || event.key === "Enter") {
      stop();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const count = matches.value.length;
      if (count) {
        const direction = event.key === "ArrowDown" ? 1 : -1;
        matchIndex.value = (matchIndex.value + direction + count) % count;
        const match = matches.value[matchIndex.value];
        if (match) locate(match.id);
      }
    } else {
      return false;
    }
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  return { active, query, status, title, toggle, stop, onKeydown };
}
