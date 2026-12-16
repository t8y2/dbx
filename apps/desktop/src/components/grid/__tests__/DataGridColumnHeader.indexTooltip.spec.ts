// @vitest-environment happy-dom

import { createApp, h, nextTick, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import DataGridColumnHeader from "../DataGridColumnHeader.vue";

const mountedApps: Array<{ app: App; host: HTMLElement }> = [];

const indexHints = {
  primary: "Primary key index: uniquely identifies each row in the table; key columns cannot be null",
  unique: "Unique index: values in the indexed columns cannot repeat",
  index: "Regular index: speeds up queries without enforcing uniqueness",
} as const;

function mountHeader(props: Record<string, unknown> = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp({
    render() {
      return h(DataGridColumnHeader, {
        actualColumnIndex: 0,
        visibleColumnIndex: 0,
        name: "test_col",
        type: "VARCHAR",
        width: 160,
        isSorted: false,
        sortMode: null,
        copyColumnNameLabel: "Copy",
        columnNameLabel: "Column",
        columnTypeLabel: "Type",
        columnCommentLabel: "Comment",
        columnSourceLabel: "Source",
        columnIndexLabel: "Index",
        columnPrimaryIndexLabel: "Primary key index",
        columnUniqueIndexLabel: "Unique index",
        columnRegularIndexLabel: "Regular index",
        columnPrimaryIndexHint: indexHints.primary,
        columnUniqueIndexHint: indexHints.unique,
        columnRegularIndexHint: indexHints.index,
        ...props,
      });
    },
  });
  app.mount(host);
  mountedApps.push({ app, host });
  return host;
}

async function hoverForTooltip(element: Element) {
  const trigger = element.parentElement!;
  vi.useFakeTimers();
  vi.spyOn(trigger, "matches").mockImplementation((selector) => selector === ":hover");
  trigger.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
  await vi.runAllTimersAsync();
  await nextTick();
  return document.querySelector<HTMLElement>('[role="tooltip"]');
}

afterEach(() => {
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("DataGridColumnHeader index indicator tooltip", () => {
  it.each([
    ["primary", "lucide-key-round", indexHints.primary],
    ["unique", "lucide-hash", indexHints.unique],
    ["index", "lucide-hash", indexHints.index],
  ] as const)("explains the %s index icon on hover", async (kind, iconClass, hint) => {
    const host = mountHeader({ columnIndexKind: kind });
    const icon = host.querySelector<SVGElement>("[data-column-index-icon]")!;
    expect(icon).toBeTruthy();
    expect(icon.getAttribute("data-index-kind")).toBe(kind);
    expect(icon.getAttribute("aria-label")).toBe(hint);
    expect(icon.hasAttribute("title")).toBe(false);
    expect(icon.classList.contains(iconClass)).toBe(true);

    const tooltip = await hoverForTooltip(icon);
    expect(tooltip).toBeTruthy();
    expect(tooltip!.textContent).toBe(hint);
  });

  it("does not render an index icon when the column has no index kind", () => {
    const host = mountHeader({ columnIndexKind: "none" });
    expect(host.querySelector("[data-column-index-icon]")).toBeNull();
  });

  it("honors the header tooltip disabled setting for the index icon", async () => {
    const host = mountHeader({ columnIndexKind: "primary", tooltipDisabled: true });
    const icon = host.querySelector<SVGElement>("[data-column-index-icon]")!;

    expect(await hoverForTooltip(icon)).toBeNull();
  });
});
