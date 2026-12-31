import { Prec, StateEffect } from "@codemirror/state";
import { EditorView, ViewPlugin, Decoration, WidgetType, keymap, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { completionStatus, hasNextSnippetField, hasPrevSnippetField } from "@codemirror/autocomplete";

export interface InlineSqlOptions {
  enabled: () => boolean;
  delay: () => number;
  acceptKey: () => "Tab" | "Mod-ArrowRight";
  complete: (prefix: string, suffix: string, signal: AbortSignal) => Promise<string>;
}
export const cancelInlineSql = StateEffect.define<null>();
const show = StateEffect.define<string>();
class Ghost extends WidgetType {
  constructor(readonly text: string) {
    super();
  }
  toDOM(view: EditorView) {
    const el = view.dom.ownerDocument.createElement("span");
    el.className = "dbx-sql-ghost";
    el.style.opacity = "0.45";
    el.style.pointerEvents = "none";
    el.setAttribute("aria-hidden", "true");
    el.textContent = this.text;
    return el;
  }
}
export function insertionOnly(response: string, prefix: string, suffix: string) {
  let value = response
    .replace(/^\s*```(?:sql)?\s*\n/i, "")
    .replace(/\n```\s*$/, "")
    .split(/[\r\n]/)[0]
    .slice(0, 512)
    .trimEnd();
  const last = prefix.slice(prefix.lastIndexOf("\n") + 1);
  if (last && value.startsWith(last)) value = value.slice(last.length);
  const lineEnd = suffix.split(/[\r\n]/)[0];
  if (lineEnd && value.endsWith(lineEnd)) value = value.slice(0, -lineEnd.length);
  if (/\s$/.test(prefix)) value = value.trimStart();
  return value.trim() && !value.includes("```") ? value : "";
}
export function inlineSqlCompletion(options: InlineSqlOptions) {
  function ready(view: EditorView) {
    const { state } = view;
    return options.enabled() && view.hasFocus && !state.readOnly && !view.composing && state.selection.ranges.length === 1 && state.selection.main.empty && !completionStatus(state) && !hasNextSnippetField(state) && !hasPrevSnippetField(state);
  }
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet = Decoration.none;
      text = "";
      timer?: ReturnType<typeof setTimeout>;
      pending?: AbortController;
      constructor(readonly view: EditorView) {}
      clear() {
        clearTimeout(this.timer);
        this.timer = undefined;
        this.pending?.abort();
        this.pending = undefined;
        this.text = "";
        this.decorations = Decoration.none;
      }
      destroy() {
        this.clear();
      }
      update(update: ViewUpdate) {
        if (update.transactions.some((t) => t.effects.some((e) => e.is(cancelInlineSql))) || (update.focusChanged && !update.view.hasFocus) || !options.enabled()) {
          this.clear();
          return;
        }
        if (update.docChanged || update.selectionSet) {
          this.clear();
          if (update.docChanged && update.transactions.some((t) => t.isUserEvent("input.type"))) this.schedule();
          return;
        }
        if (this.text && completionStatus(update.state)) {
          this.clear();
          return;
        }
        for (const t of update.transactions)
          for (const e of t.effects)
            if (e.is(show)) {
              this.text = e.value;
              this.decorations = Decoration.set([Decoration.widget({ widget: new Ghost(this.text), side: 1 }).range(update.state.selection.main.head)]);
            }
      }
      schedule() {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          this.timer = undefined;
          void this.request();
        }, options.delay());
      }
      async request() {
        const view = this.view;
        if (!ready(view)) return;
        const { doc, selection } = view.state;
        const pos = selection.main.head;
        const prefix = doc.sliceString(Math.max(0, pos - 2000), pos);
        if (!prefix.trim()) return;
        const suffix = doc.sliceString(pos, Math.min(doc.length, pos + 400));
        const controller = new AbortController();
        this.pending = controller;
        try {
          const response = await options.complete(prefix, suffix, controller.signal);
          if (controller.signal.aborted || this.pending !== controller || !ready(view) || view.state.doc !== doc || view.state.selection.main.head !== pos) return;
          const value = insertionOnly(response, prefix, suffix);
          if (value) view.dispatch({ effects: show.of(value) });
        } catch {
          // A missing provider, transient error or cancellation must never block typing.
        } finally {
          if (this.pending === controller) this.pending = undefined;
        }
      }
    },
    { decorations: (instance) => instance.decorations },
  );
  function accept(view: EditorView, key: "Tab" | "Mod-ArrowRight") {
    const text = view.plugin(plugin)?.text;
    if (!text || key !== options.acceptKey() || !ready(view)) return false;
    const from = view.state.selection.main.head;
    view.dispatch({ changes: { from, insert: text }, selection: { anchor: from + text.length }, userEvent: "input.complete", scrollIntoView: true });
    return true;
  }
  return [
    plugin,
    Prec.highest(
      keymap.of([
        { key: "Tab", run: (view) => accept(view, "Tab") },
        { key: "Mod-ArrowRight", run: (view) => accept(view, "Mod-ArrowRight") },
        {
          key: "Escape",
          run: (view) => {
            const instance = view.plugin(plugin);
            if (!instance || (!instance.timer && !instance.pending && !instance.text)) return false;
            const shown = !!instance.text;
            view.dispatch({ effects: cancelInlineSql.of(null) });
            return shown;
          },
        },
      ]),
    ),
    EditorView.domEventHandlers({
      compositionstart(_event, view) {
        view.dispatch({ effects: cancelInlineSql.of(null) });
      },
      compositionend(_event, view) {
        if (options.enabled()) view.plugin(plugin)?.schedule();
      },
    }),
  ];
}
