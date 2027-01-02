<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from "vue";
import { SIDEBAR_HOVER_DELAY_DEFAULT, normalizeSidebarHoverDelay } from "@/lib/sidebar/sidebarHoverSettings";
import { isPanelResizing } from "@/lib/app/panelResizeState";
import { workspaceSidebarPanelClasses } from "@/lib/layout/workspaceMinimums";

const props = withDefaults(defineProps<{ pinned: boolean; dockRight?: boolean; enabled: boolean; classicLayout: boolean; overlayPinned?: boolean; workspaceMinimums?: boolean; hoverEnabled?: boolean; hoverDelay?: number }>(), { hoverEnabled: true, hoverDelay: SIDEBAR_HOVER_DELAY_DEFAULT });
const pinnedPanelClass = computed(() => workspaceSidebarPanelClasses({ minimumsActive: props.workspaceMinimums === true }));
const panel = ref<HTMLElement | null>(null);
const revealed = ref(false);
const showEdge = computed(() => props.enabled && props.hoverEnabled && !props.pinned);
const visible = computed(() => props.enabled && (props.pinned || revealed.value));
let inside = false;
let pressed = false;
let openTimer: ReturnType<typeof setTimeout> | undefined;
let closeTimer: ReturnType<typeof setTimeout> | undefined;

function clearTimers() {
  clearTimeout(openTimer);
  clearTimeout(closeTimer);
}

function dismiss() {
  clearTimers();
  revealed.value = false;
  inside = false;
  pressed = false;
}

// These surfaces are teleported to body, outside the sidebar's pointer region.
// Hold the preview while an interaction is open, including nested menus/dialogs.
function hasOpenSurface() {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-dbx-context-menu], [role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"]')).some((surface) => {
    for (let node: HTMLElement | null = surface; node; node = node.parentElement) {
      if (node.hidden || node.getAttribute("data-state") === "closed" || node.getAttribute("aria-hidden") === "true") return false;
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden") return false;
    }
    return true;
  });
}

function scheduleClose(delay = 300) {
  clearTimeout(closeTimer);
  if (!revealed.value || props.pinned || inside) return;
  closeTimer = setTimeout(() => {
    if (inside) return;
    if (pressed || isPanelResizing.value || hasOpenSurface()) {
      scheduleClose(100);
      return;
    }
    if (panel.value?.contains(document.activeElement) && document.activeElement instanceof HTMLElement) document.activeElement.blur();
    dismiss();
  }, delay);
}

function enterEdge(event: PointerEvent) {
  if (event.pointerType === "touch" || event.buttons || !showEdge.value) return;
  inside = true;
  clearTimers();
  if (revealed.value) return;
  openTimer = setTimeout(() => {
    revealed.value = true;
  }, normalizeSidebarHoverDelay(props.hoverDelay));
}

function enterPanel() {
  inside = true;
  clearTimers();
}

function leave() {
  inside = false;
  clearTimeout(openTimer);
  scheduleClose();
}

function pointerDown() {
  pressed = true;
}

function pointerUp() {
  pressed = false;
  scheduleClose();
}

watch(() => [props.pinned, props.dockRight, props.enabled, props.hoverEnabled, props.hoverDelay], dismiss, { flush: "sync" });
watch(isPanelResizing, (resizing) => {
  if (!resizing) scheduleClose();
});
watch(revealed, (open, _previous, onCleanup) => {
  if (!open) return;
  document.addEventListener("pointerdown", pointerDown, true);
  document.addEventListener("pointerup", pointerUp, true);
  document.addEventListener("pointercancel", pointerUp, true);
  window.addEventListener("blur", dismiss);
  onCleanup(() => {
    document.removeEventListener("pointerdown", pointerDown, true);
    document.removeEventListener("pointerup", pointerUp, true);
    document.removeEventListener("pointercancel", pointerUp, true);
    window.removeEventListener("blur", dismiss);
  });
});
onUnmounted(clearTimers);
defineExpose({ dismiss });
</script>

<template>
  <div class="contents" :class="{ 'sidebar-reveal-anchor': dockRight && showEdge }">
    <div v-if="showEdge" data-sidebar-reveal-edge :data-sidebar-right="dockRight ? '' : undefined" aria-hidden="true" class="sidebar-reveal-edge" @pointerenter="enterEdge" @pointerleave="leave" />
    <Transition :name="pinned && !overlayPinned ? '' : 'sidebar-reveal'">
      <div
        v-show="visible"
        ref="panel"
        data-sidebar-reveal-panel
        :data-sidebar-right="dockRight ? '' : undefined"
        :data-sidebar-preview="!pinned && revealed ? '' : undefined"
        :class="pinned && !overlayPinned ? pinnedPanelClass : ['sidebar-reveal-overlay bg-background-solid', { 'sidebar-reveal-inset': !classicLayout }]"
        @pointerenter="enterPanel"
        @pointerleave="leave"
      >
        <slot />
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.sidebar-reveal-edge {
  position: absolute;
  inset: 0 auto 0 0;
  width: 6px;
  z-index: 31;
}
.sidebar-reveal-overlay {
  position: absolute;
  inset: 0 auto 0 0;
  z-index: 30;
  box-shadow: 6px 0 20px rgb(0 0 0 / 18%);
}
.sidebar-reveal-inset {
  top: 4px;
  bottom: 4px;
  left: 4px;
  border-radius: var(--radius);
}
[data-sidebar-reveal-panel][data-sidebar-right],
.sidebar-reveal-anchor[data-outer-panels] {
  order: 1;
}
.sidebar-reveal-edge[data-sidebar-right],
.sidebar-reveal-overlay[data-sidebar-right] {
  left: auto;
  right: 0;
}
.sidebar-reveal-overlay[data-sidebar-right] {
  box-shadow: -6px 0 20px rgb(0 0 0 / 18%);
}
.sidebar-reveal-inset[data-sidebar-right] {
  right: 4px;
}
/* 右侧热区和预览共用编辑器末端的定位点，不占用面板宽度或额外列间距。 */
.sidebar-reveal-anchor[data-outer-panels] {
  display: block;
  position: relative;
  width: 0;
}
.app-panel-gutter .sidebar-reveal-anchor[data-outer-panels] {
  margin-left: -4px;
}
.sidebar-reveal-anchor[data-outer-panels] .sidebar-reveal-overlay {
  inset: 0 0 0 auto;
  width: max-content;
}
.sidebar-reveal-enter-active,
.sidebar-reveal-leave-active {
  transition:
    transform 180ms ease,
    opacity 180ms ease;
}
.sidebar-reveal-enter-from,
.sidebar-reveal-leave-to {
  transform: translateX(-100%);
  opacity: 0;
}
.sidebar-reveal-enter-from[data-sidebar-right],
.sidebar-reveal-leave-to[data-sidebar-right] {
  transform: translateX(100%);
}
.sidebar-reveal-leave-active {
  pointer-events: none;
}
@media (prefers-reduced-motion: reduce) {
  .sidebar-reveal-enter-active,
  .sidebar-reveal-leave-active {
    transition: none;
  }
}
</style>
