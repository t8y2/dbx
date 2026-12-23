/**
 * Progressive condensation for the per-group SQL editor toolbar.
 *
 * The tier is NOT derived from fixed width breakpoints — the control set
 * changes per database type, transaction state, and feature flags, so any
 * static guess would over- or under-condense. Instead the toolbar measures its
 * own row: while the content overflows the available width it steps up one
 * tier (moving controls into the overflow menu). Each expanded tier's measured
 * requirement is retained, so the toolbar can restore the fullest tier that
 * fits without relying on scrollWidth from the already-condensed flex row.
 *
 * - Tier 0: full layout.
 * - Tier 1: secondary edit/entry actions (compress, keyword case, semantic
 *   diagnostics, open SQL, import archive, paste-in-condition, multi-execute)
 *   move into the overflow menu.
 * - Tier 2: format and the database helper buttons (clear / set-default) join
 *   the overflow menu.
 * - Tier 3: the explain-analyze toggle and the schema/catalog selectors leave
 *   the row; the row keeps execute, explain, save, transaction controls, the
 *   connection and database selectors (hard-truncated), and the overflow menu.
 */
export type EditorToolbarTier = 0 | 1 | 2 | 3;

export const EDITOR_TOOLBAR_MAX_TIER = 3;

/** Slack (px) required before giving a tier back — absorbs rendering jitter. */
export const EDITOR_TOOLBAR_STEP_DOWN_SLACK_PX = 48;
/**
 * Sub-pixel tolerance for the overflow check (px). Under fractional UI zoom
 * (105% / 110% …) a flex pane has a fractional CSS width while `clientWidth`
 * floors and `scrollWidth` ceils it, so a row with plenty of slack still
 * reports `scrollWidth = clientWidth + 1` and would condense every tier and
 * stay stuck (#17338). Match the 1px overflow tolerance used elsewhere
 * (useTabTitleTruncation, useTableInfoHeaderLayout).
 */
export const EDITOR_TOOLBAR_OVERFLOW_TOLERANCE_PX = 1;
/** How much wider the pane must grow (px) vs the last condensation before stepping down. */
export const EDITOR_TOOLBAR_STEP_DOWN_MIN_GROWTH_PX = 64;

export interface EditorToolbarTierInput {
  tier: EditorToolbarTier;
  /** Measured inner width of the toolbar row. */
  availableWidth: number;
  /** Measured extent of the row's content (scrollWidth), including overflow. */
  contentWidth: number;
  /** Toolbar width when the current tier was condensed into; anchors step-down hysteresis. */
  condensedAtWidth?: number;
  /** Required widths captured immediately before each tier was condensed. */
  expandedTierRequiredWidths?: Partial<Record<EditorToolbarTier, number>>;
}

/**
 * Resolves the next toolbar tier from real measurements. Monotonic per
 * measurement. Known expanded-tier widths allow a widened pane to restore the
 * best fitting tier in one render; the growth-based branch remains as a safe
 * fallback for callers without historical measurements.
 */
export function resolveNextEditorToolbarTier(input: EditorToolbarTierInput): EditorToolbarTier {
  const { tier, availableWidth, contentWidth, condensedAtWidth = 0, expandedTierRequiredWidths } = input;
  if (!Number.isFinite(availableWidth) || !Number.isFinite(contentWidth) || availableWidth <= 0 || contentWidth <= 0) {
    // Unmeasured (first paint, hosts without ResizeObserver) keeps the current tier.
    return tier;
  }
  if (contentWidth > availableWidth + EDITOR_TOOLBAR_OVERFLOW_TOLERANCE_PX && tier < EDITOR_TOOLBAR_MAX_TIER) {
    return (tier + 1) as EditorToolbarTier;
  }
  if (tier > 0 && expandedTierRequiredWidths) {
    const grewSinceCondensation = condensedAtWidth <= 0 || availableWidth - condensedAtWidth >= EDITOR_TOOLBAR_STEP_DOWN_MIN_GROWTH_PX;
    for (let candidate = 0; candidate < tier; candidate += 1) {
      const requiredWidth = expandedTierRequiredWidths[candidate as EditorToolbarTier];
      if (grewSinceCondensation && requiredWidth && availableWidth >= requiredWidth + EDITOR_TOOLBAR_STEP_DOWN_SLACK_PX) {
        return candidate as EditorToolbarTier;
      }
    }
  }
  if (tier > 0 && availableWidth - contentWidth >= EDITOR_TOOLBAR_STEP_DOWN_SLACK_PX && availableWidth - condensedAtWidth >= EDITOR_TOOLBAR_STEP_DOWN_MIN_GROWTH_PX) {
    return (tier - 1) as EditorToolbarTier;
  }
  return tier;
}
