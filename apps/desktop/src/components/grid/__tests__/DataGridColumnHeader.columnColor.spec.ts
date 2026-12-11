// @vitest-environment happy-dom

import { createApp, h, nextTick, type App } from "vue";
import { afterEach, describe, expect, it } from "vitest";
import DataGridColumnHeader from "../DataGridColumnHeader.vue";

const mountedApps: Array<{ app: App; host: HTMLElement }> = [];

function mountHeader(props: Record<string, unknown>) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp({
    render() {
      return h(DataGridColumnHeader, {
        actualColumnIndex: 0,
        visibleColumnIndex: 0,
        name: "test_col",
        copyColumnNameLabel: "Copy",
        columnNameLabel: "Column",
        columnTypeLabel: "Type",
        columnCommentLabel: "Comment",
        columnSourceLabel: "Source",
        columnIndexLabel: "Index",
        columnPrimaryIndexLabel: "PK",
        columnUniqueIndexLabel: "Unique",
        columnRegularIndexLabel: "Regular",
        ...props,
      });
    },
  });
  app.mount(host);
  mountedApps.push({ app, host });
  return host;
}

afterEach(() => {
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
  document.body.innerHTML = "";
});

describe("DataGridColumnHeader column color tint", () => {
  it("renders no tint when the column has no color", () => {
    const host = mountHeader({});
    expect(host.querySelector("[data-column-color-tint]")).toBeNull();
  });

  it("paints the resolved color behind the header content", async () => {
    const host = mountHeader({ columnColor: "rgb(219, 234, 254)" });
    await nextTick();
    const tint = host.querySelector<HTMLElement>("[data-column-color-tint]");
    expect(tint).not.toBeNull();
    expect(tint?.style.backgroundColor).toBe("rgb(219, 234, 254)");
    expect(tint?.getAttribute("aria-hidden")).toBe("true");
    // The tint must sit below the name so it never intercepts clicks or hides text.
    expect(tint?.nextElementSibling?.textContent).toContain("test_col");
  });

  it("keeps the type and comment lines above the tint", async () => {
    const host = mountHeader({
      columnColor: "rgb(219, 234, 254)",
      columnType: "varchar(255)",
      columnComment: "Current status",
      showTypeLine: true,
      showCommentLine: true,
    });
    await nextTick();
    expect(host.querySelector("[data-column-color-tint]")).not.toBeNull();
    const typeLine = host.querySelector<HTMLElement>("[data-grid-header-type-line]");
    const commentLine = host.querySelector<HTMLElement>("[data-grid-header-comment-line]");
    expect(typeLine?.textContent).toBe("varchar(255)");
    expect(commentLine?.textContent).toBe("Current status");
    // happy-dom computes no z-order, so pin the structural guarantee instead: the tint is a
    // positioned overlay that paints above unpositioned blocks, so both lines must be positioned too.
    expect(typeLine?.classList.contains("relative")).toBe(true);
    expect(commentLine?.classList.contains("relative")).toBe(true);
  });

  it("steps aside for the selected and search-match states", async () => {
    const selected = mountHeader({ columnColor: "rgb(219, 234, 254)", selected: true });
    const searched = mountHeader({ columnColor: "rgb(219, 234, 254)", searchMatch: true });
    await nextTick();
    expect(selected.querySelector("[data-column-color-tint]")).toBeNull();
    expect(searched.querySelector("[data-column-color-tint]")).toBeNull();
  });
});
