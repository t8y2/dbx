import { nextTick, onUnmounted, ref, watch, type Ref, type WatchSource } from "vue";
import { deferUntilPanelResizeEnd } from "@/lib/app/panelResizeState";
import { resolveNextEditorToolbarTier, type EditorToolbarTier } from "@/lib/tabs/editorToolbarLayout";

/**
 * Measured progressive condensation for single-row toolbars — the same
 * mechanism as the SQL editor toolbar (resolveNextEditorToolbarTier): while
 * the row's content overflows its available width the tier steps up (moving
 * controls into an overflow menu); it only steps back down when there is real
 * slack AND the pane has grown meaningfully since the last condensation, so a
 * static narrow layout can never oscillate.
 *
 * Measurement contract: the toolbar row must be `overflow-hidden` with
 * non-shrinking (shrink-0) or floored (min-w-*) children, so scrollWidth
 * reliably exceeds clientWidth once nothing can shrink any further. Pure
 * `truncate` children without a floor collapse to zero width before the row
 * ever reports overflow, which would silently disable condensation.
 *
 * @param rootRef the toolbar row element
 * @param revalidateSources reactive sources whose change alters the row's
 *   visible control set (active tab, feature flags, conditional controls);
 *   each change re-measures, because hiding/restoring controls changes the
 *   content extent without resizing the toolbar box.
 */
export function useToolbarOverflow(rootRef: Ref<HTMLElement | null>, revalidateSources: WatchSource[] = []) {
  const tier = ref<EditorToolbarTier>(0);
  // Available width when the current tier was condensed into; anchors the
  // step-down hysteresis so a static narrow layout cannot oscillate.
  const condensedAtWidth = ref(0);
  // A condensed flex row can shrink its scrollWidth along with the viewport,
  // so keep the measured requirement for each expanded tier before hiding its
  // labels. This lets a widened row restore labels even when the condensed row
  // reports no slack of its own.
  let expandedTierRequiredWidths: Partial<Record<EditorToolbarTier, number>> = {};
  let resizeObserver: ResizeObserver | undefined;

  function measure() {
    const element = rootRef.value;
    if (!element) {
      return;
    }
    // clientWidth/scrollWidth reads force a document-wide synchronous relayout
    // on every resize notification; skip them during divider drags and take a
    // single measurement when the drag ends.
    if (deferUntilPanelResizeEnd(measure)) return;
    const next = resolveNextEditorToolbarTier({
      tier: tier.value,
      availableWidth: element.clientWidth,
      contentWidth: element.scrollWidth,
      condensedAtWidth: condensedAtWidth.value,
      expandedTierRequiredWidths,
    });
    if (next !== tier.value) {
      if (next > tier.value) {
        expandedTierRequiredWidths[tier.value] = Math.max(expandedTierRequiredWidths[tier.value] ?? 0, element.scrollWidth);
        condensedAtWidth.value = element.clientWidth;
      }
      tier.value = next;
    }
  }

  // Resetting a condensed row also triggers the tier watcher. Measure once
  // per render so the next tier never uses the previous tier's DOM width.
  let measureQueued = false;
  function queueMeasure() {
    if (measureQueued) return;
    measureQueued = true;
    void nextTick(() => {
      measureQueued = false;
      measure();
    });
  }

  watch(tier, queueMeasure);

  if (revalidateSources.length > 0) {
    watch(revalidateSources, () => {
      tier.value = 0;
      condensedAtWidth.value = 0;
      expandedTierRequiredWidths = {};
      queueMeasure();
    });
  }

  watch(
    rootRef,
    (element) => {
      resizeObserver?.disconnect();
      resizeObserver = undefined;
      // A freshly attached row (mode switch, tab remount) starts from the full
      // layout and converges from real measurements instead of inheriting a
      // stale tier from whatever was previously measured.
      tier.value = 0;
      condensedAtWidth.value = 0;
      expandedTierRequiredWidths = {};
      if (element && typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver(measure);
        resizeObserver.observe(element);
      }
      queueMeasure();
    },
    { flush: "post" },
  );

  onUnmounted(() => {
    resizeObserver?.disconnect();
    resizeObserver = undefined;
  });

  return { tier, measure };
}
