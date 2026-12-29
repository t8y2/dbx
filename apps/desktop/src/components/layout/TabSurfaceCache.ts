import { computed, defineComponent, h, KeepAlive, type PropType } from "vue";

const HOT_TAB_SURFACE_CACHE_SIZE = 6;

// KeepAlive's include/exclude filters match component names, not tab keys.
// Give each hot tab its own boundary so closing or moving one tab can unmount
// just that surface without losing the other editors' views and undo histories.
export default defineComponent({
  name: "TabSurfaceCache",
  props: {
    activeId: { type: String, required: true },
    tabIds: { type: Array as PropType<string[]>, required: true },
  },
  setup(props, { slots }) {
    const hotIds = computed<string[]>((previous = []) => {
      const inactive = previous.filter((id) => id !== props.activeId && props.tabIds.includes(id));
      return [...inactive, props.activeId].slice(-HOT_TAB_SURFACE_CACHE_SIZE);
    });

    return () => hotIds.value.map((id) => h(KeepAlive, { key: id, max: 1 }, id === props.activeId ? slots.default : undefined));
  },
});
