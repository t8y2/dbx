import { h, type Component } from "vue";

const swatchIconCache = new Map<string, Component>();

/**
 * Menu icon showing a solid color dot. The context menu renders icons as
 * `<component :is="icon" class="size-4 …">`, so the root span takes the size
 * classes and the inner dot stays centered.
 */
export function dataGridColumnColorSwatchIcon(color: string): Component {
  const cached = swatchIconCache.get(color);
  if (cached) return cached;
  const icon: Component = {
    name: "DataGridColumnColorSwatchIcon",
    render() {
      return h("span", { class: "inline-flex items-center justify-center", "data-column-color-swatch": color }, [h("span", { class: "size-3 rounded-full border border-black/15 dark:border-white/20", style: { backgroundColor: color } })]);
    },
  };
  swatchIconCache.set(color, icon);
  return icon;
}
