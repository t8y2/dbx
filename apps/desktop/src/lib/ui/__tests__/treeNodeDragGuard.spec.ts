// @vitest-environment happy-dom

import { describe, expect, it } from "vitest";
import { TREE_NODE_DRAG_THRESHOLD_PX, hasDragBlockingModifier, hasExceededTreeNodeDragThreshold, isInteractiveDragExclusionTarget, isPrimaryDragButtonHeld, isPrimaryDragStartEvent } from "@/lib/ui/treeNodeDragGuard";

describe("treeNodeDragGuard", () => {
  it("only arms drags when the primary button is actually held", () => {
    expect(isPrimaryDragStartEvent({ button: 0, buttons: 1 })).toBe(true);
    expect(isPrimaryDragStartEvent({ button: 0, buttons: 1, pointerType: "mouse" })).toBe(true);

    // macOS WKWebView trackpad tap-to-click reports button=0 with buttons=0.
    expect(isPrimaryDragStartEvent({ button: 0, buttons: 0 })).toBe(false);
    expect(isPrimaryDragStartEvent({ button: 2, buttons: 2 })).toBe(false);
    expect(isPrimaryDragStartEvent({ button: 1, buttons: 4 })).toBe(false);
    expect(isPrimaryDragStartEvent({ button: 0, buttons: 1, pointerType: "touch" })).toBe(false);
  });

  it("tracks whether the primary button remains held during movement", () => {
    expect(isPrimaryDragButtonHeld({ buttons: 1 })).toBe(true);
    expect(isPrimaryDragButtonHeld({ buttons: 3 })).toBe(true);
    expect(isPrimaryDragButtonHeld({ buttons: 0 })).toBe(false);
    expect(isPrimaryDragButtonHeld({ buttons: 2 })).toBe(false);
  });

  it("treats modifier clicks as non-drag gestures", () => {
    expect(hasDragBlockingModifier({ shiftKey: false, metaKey: false, ctrlKey: false, altKey: false })).toBe(false);
    expect(hasDragBlockingModifier({ shiftKey: true, metaKey: false, ctrlKey: false, altKey: false })).toBe(true);
    expect(hasDragBlockingModifier({ shiftKey: false, metaKey: true, ctrlKey: false, altKey: false })).toBe(true);
    expect(hasDragBlockingModifier({ shiftKey: false, metaKey: false, ctrlKey: true, altKey: false })).toBe(true);
    expect(hasDragBlockingModifier({ shiftKey: false, metaKey: false, ctrlKey: false, altKey: true })).toBe(true);
  });

  it("absorbs micro-movement jitter below the Euclidean threshold and activates at or above it", () => {
    expect(TREE_NODE_DRAG_THRESHOLD_PX).toBe(10);
    expect(hasExceededTreeNodeDragThreshold(100, 100, 105, 100)).toBe(false);
    expect(hasExceededTreeNodeDragThreshold(100, 100, 106, 106)).toBe(false);
    expect(hasExceededTreeNodeDragThreshold(100, 100, 109, 100)).toBe(false);
    expect(hasExceededTreeNodeDragThreshold(100, 100, 110, 100)).toBe(true);
    expect(hasExceededTreeNodeDragThreshold(100, 100, 100, 110)).toBe(true);
    expect(hasExceededTreeNodeDragThreshold(100, 100, 106, 108)).toBe(true);
  });

  it("excludes presses originating on interactive controls inside a row", () => {
    const row = document.createElement("div");
    const label = document.createElement("span");
    const button = document.createElement("button");
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const input = document.createElement("input");
    const noDrag = document.createElement("div");
    noDrag.dataset.noDrag = "true";
    button.append(icon);
    row.append(label, button, input, noDrag);

    expect(isInteractiveDragExclusionTarget(row)).toBe(false);
    expect(isInteractiveDragExclusionTarget(label)).toBe(false);
    expect(isInteractiveDragExclusionTarget(button)).toBe(true);
    expect(isInteractiveDragExclusionTarget(icon)).toBe(true);
    expect(isInteractiveDragExclusionTarget(input)).toBe(true);
    expect(isInteractiveDragExclusionTarget(noDrag)).toBe(true);
    expect(isInteractiveDragExclusionTarget(null)).toBe(false);
  });
});
