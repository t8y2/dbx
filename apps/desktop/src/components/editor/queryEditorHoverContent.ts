import { copyToClipboard } from "@/lib/common/clipboard";
import { normalizeAlignedSqlWhitespace } from "@/lib/editor/hoverTableSql";
import { constrainSqlHoverLayout } from "@/lib/editor/sqlHoverLayout";
import { createHoverSearch, type HoverSearchController } from "@/lib/editor/sqlHoverSearch";
import { clampEditorFontSize } from "@/lib/editor/editorZoom";
import { formatMetadataColumnTypeLabel } from "@/lib/dataGrid/dataGridColumnType";
import type { ColumnInfo, DatabaseType } from "@/types/database";
import type { SqlHighlighter } from "@/lib/sql/sqlHighlighter";
import { watch, type Ref } from "vue";
import type { Composer } from "vue-i18n";
import type { useToast } from "@/composables/useToast";

interface QueryEditorHoverContentOptions {
  isDark: Readonly<Ref<boolean>>;
  t: Composer["t"];
  toast: ReturnType<typeof useToast>["toast"];
  editorFontSize?: Readonly<Ref<number>>;
}

export function createQueryEditorHoverContent(options: QueryEditorHoverContentOptions) {
  const { isDark, t, toast, editorFontSize } = options;
  let hoverSqlHighlighter: SqlHighlighter | null = null;

  function createHoverDom(title: string, detail: string, sqlContent?: string, rows: string[] = [], onPin?: () => void): { dom: HTMLElement; mount?: () => void; destroy?: () => void } {
    const dom = document.createElement("div");
    dom.className = "rounded-md border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md";
    if (!sqlContent) {
      // CodeMirror positions the tooltip absolutely. Use the text's natural width
      // before positioning so the shrink-to-fit width cannot force early wraps.
      dom.className += " w-max max-w-[min(24rem,calc(100vw-1rem))] whitespace-pre-wrap wrap-anywhere";
    }

    const heading = document.createElement("div");
    heading.className = "font-medium";
    heading.textContent = title;
    dom.appendChild(heading);

    const detailNode = document.createElement("div");
    // Reserve space for the table comment and cap it on short screens so the DDL stays visible.
    const detailSize = sqlContent ? "max-h-[min(12vh,6rem)] shrink-0" : "max-h-24";
    detailNode.className = `mt-1 ${detailSize} max-w-sm overflow-auto whitespace-pre-wrap wrap-break-word text-muted-foreground`;
    detailNode.textContent = detail;
    dom.appendChild(detailNode);

    let layoutController: ReturnType<typeof constrainSqlHoverLayout> | null = null;
    let handleCopy: ((event: ClipboardEvent) => void) | null = null;
    let searchController: HoverSearchController | null = null;
    let stopWatchingFontSize: (() => void) | undefined;

    if (sqlContent || onPin) {
      heading.className = "flex items-center justify-between gap-3 font-medium";
      const headingText = document.createElement("span");
      headingText.className = "min-w-0 truncate";
      headingText.textContent = title;
      heading.replaceChildren(headingText);

      const actions = document.createElement("div");
      actions.className = "flex shrink-0 items-center gap-1";
      heading.appendChild(actions);

      function addAction(label: string, activate: () => void) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "rounded border border-border/60 px-1.5 py-0.5 text-[11px] leading-none text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";
        button.textContent = label;
        button.title = label;
        button.setAttribute("aria-label", label);
        button.addEventListener("pointerdown", (event) => {
          // Keep CodeMirror's editor gestures from dismissing the tooltip
          // before the action receives its click.
          event.preventDefault();
          event.stopPropagation();
        });
        button.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          activate();
        });
        actions.appendChild(button);
      }

      if (sqlContent)
        addAction(t("grid.copyDdl"), async () => {
          try {
            await copyToClipboard(normalizeAlignedSqlWhitespace(sqlContent));
            toast(t("contextMenu.ddlCopied"), 2000);
          } catch (error: any) {
            toast(t("grid.copyFailed", { message: error?.message || String(error) }), 5000);
          }
        });
      if (onPin) addAction(t("editor.structurePeek.pinPreview"), onPin);
    }

    if (sqlContent) {
      const separator = document.createElement("div");
      separator.className = "mt-2 border-t border-border/60";
      dom.appendChild(separator);

      const sqlContainer = document.createElement("div");
      sqlContainer.className = "mt-1.5 text-[11px] leading-normal whitespace-pre font-mono";
      if (editorFontSize) {
        stopWatchingFontSize = watch(
          editorFontSize,
          (size) => {
            sqlContainer.style.fontSize = `${clampEditorFontSize(size)}px`;
            layoutController?.refresh();
          },
          { immediate: true },
        );
      }

      if (hoverSqlHighlighter) {
        sqlContainer.innerHTML = hoverSqlHighlighter(sqlContent, isDark.value ? "dark" : "light");
      } else {
        sqlContainer.className += " text-muted-foreground";
        sqlContainer.textContent = sqlContent;
      }

      // 纯前端搜索：在已生成的 DDL 内容上做大小写不敏感匹配并高亮，不重新请求元数据/DDL。
      // originalHtml 必须在挂到文档前、内容渲染后捕获，作为每次搜索的还原基线。
      searchController = createHoverSearch({
        target: sqlContainer,
        originalHtml: sqlContainer.innerHTML,
        placeholder: t("grid.hoverSearchPlaceholder"),
        noResultLabel: t("grid.hoverSearchNoResult"),
        debounceMs: 120,
      });
      dom.appendChild(searchController.element);

      dom.appendChild(sqlContainer);
      dom.appendChild(searchController.status);
      // 返回 mount/destroy 给 CodeMirror TooltipView 生命周期钩子，
      // 避免 MutationObserver 监听 body 全子树来兜底清理。
      layoutController = constrainSqlHoverLayout(dom, sqlContainer);

      // The tooltip pads column names/types with literal spaces so they line up
      // visually (see alignColumnRows). Selecting that text and copying it via
      // the native OS/browser copy carries those spaces verbatim, which shows
      // up as long literal space runs when pasted into a plain-text editor.
      // Normalize just the clipboard payload so the on-screen alignment is
      // untouched but paste targets get clean single-spaced SQL.
      handleCopy = (event: ClipboardEvent) => {
        const selection = document.getSelection();
        if (!selection || selection.isCollapsed) return;
        if (!dom.contains(selection.anchorNode) && !dom.contains(selection.focusNode)) return;
        const text = selection.toString();
        if (text !== sqlContent) return;
        const normalized = normalizeAlignedSqlWhitespace(text);
        if (normalized === text) return;
        event.clipboardData?.setData("text/plain", normalized);
        event.preventDefault();
      };
    }

    for (const row of rows) {
      const rowNode = document.createElement("div");
      rowNode.className = "mt-1 font-mono text-muted-foreground";
      rowNode.textContent = row;
      dom.appendChild(rowNode);
    }

    return {
      dom,
      mount:
        layoutController || handleCopy || searchController
          ? () => {
              layoutController?.mount();
              searchController?.pinTooltip(dom.closest<HTMLElement>(".cm-tooltip") ?? dom);
              if (handleCopy) document.addEventListener("copy", handleCopy);
            }
          : undefined,
      destroy:
        layoutController || handleCopy || searchController
          ? () => {
              stopWatchingFontSize?.();
              layoutController?.destroy();
              searchController?.destroy();
              if (handleCopy) document.removeEventListener("copy", handleCopy);
            }
          : undefined,
    };
  }

  function createTableHoverDom(title: string, detail: string, columns: ColumnInfo[], databaseType?: DatabaseType, onPin?: () => void) {
    const tooltip = createHoverDom(title, detail, undefined, [], onPin);
    const wrapper = document.createElement("div");
    wrapper.className = "mt-2 max-h-[min(35vh,15rem)] overflow-auto overscroll-contain rounded border";
    const table = document.createElement("table");
    table.className = "w-full text-left";
    const header = table.createTHead();
    header.className = "sticky top-0 bg-muted text-muted-foreground";
    const heading = header.insertRow();
    for (const label of [t("grid.columnName"), t("grid.columnType"), t("structureEditor.comment")]) {
      const cell = document.createElement("th");
      cell.className = "whitespace-nowrap px-2 py-1 font-medium";
      cell.scope = "col";
      cell.textContent = label;
      heading.appendChild(cell);
    }
    const body = table.createTBody();
    for (const column of columns) {
      const row = body.insertRow();
      row.className = "border-t";
      const name = row.insertCell();
      name.className = "whitespace-nowrap px-2 py-1 font-medium";
      name.textContent = column.name;
      const type = row.insertCell();
      type.className = "whitespace-nowrap px-2 py-1 font-mono text-muted-foreground";
      type.textContent = formatMetadataColumnTypeLabel({
        dataType: column.data_type,
        characterMaximumLength: column.character_maximum_length,
        numericPrecision: column.numeric_precision,
        numericScale: column.numeric_scale,
        databaseType,
      });
      const comment = row.insertCell();
      comment.className = "min-w-0 px-2 py-1 text-muted-foreground";
      comment.textContent = column.comment || "";
    }
    wrapper.appendChild(table);
    tooltip.dom.appendChild(wrapper);
    return tooltip;
  }

  function initializeHighlighter() {
    void (async () => {
      try {
        const { createShikiSqlHighlighter } = await import("@/lib/sql/sqlHighlighter");
        hoverSqlHighlighter = await createShikiSqlHighlighter({
          appearance: () => (isDark.value ? "dark" : "light"),
        });
      } catch {
        // Highlighter unavailable; hover falls back to plain text
      }
    })();
  }

  return { createHoverDom, createTableHoverDom, initializeHighlighter };
}
