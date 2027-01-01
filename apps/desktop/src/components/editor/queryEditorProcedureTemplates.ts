import type { EditorView } from "@codemirror/view";
import type { SqlKeywordCase } from "@/lib/sql/sqlCompletion";
import type { QueryEditorProps } from "./queryEditorTypes";

const templates = [
  { label: "IF … THEN … ELSE", body: "IF ${1:TRUE} THEN\n\t${2:NULL;}\nELSE\n\t${3:NULL;}\nEND IF;${0}" },
  { label: "FOR … IN … LOOP", body: "FOR ${1:i} IN ${2:1}..${3:10} LOOP\n\t${4:NULL;}\nEND LOOP;${0}" },
  { label: "WHILE … LOOP", body: "WHILE ${1:FALSE} LOOP\n\t${2:NULL;}\nEND LOOP;${0}" },
];

export function procedureTemplateActions(
  view: EditorView,
  position: number,
  props: QueryEditorProps,
  currentView: () => EditorView | null,
  snippetCompletion: typeof import("@codemirror/autocomplete").snippetCompletion,
  snippetDatabaseType: () => QueryEditorProps["databaseType"],
  keywordCase: SqlKeywordCase,
) {
  const { databaseType, connectionId, database, schema, tabId } = props;
  const { doc, selection } = view.state;
  const dialect = snippetDatabaseType();
  if (dialect !== "oracle" && dialect !== "postgres") return [];
  if (props.readOnly || view.state.readOnly || selection.ranges.length !== 1 || !selection.main.empty) return [];

  return templates.map(({ label, body }) => ({
    label: keywordCase === "lower" ? label.toLowerCase() : label,
    action: () => {
      // 菜单打开后可能切换标签或对象。只在原文档和光标仍然有效时插入，不覆盖已有选区。
      if (currentView() !== view || view.state.doc !== doc || !view.state.selection.eq(selection) || props.readOnly || view.state.readOnly) return;
      if (dialect !== snippetDatabaseType() || tabId !== props.tabId || databaseType !== props.databaseType || connectionId !== props.connectionId || database !== props.database || schema !== props.schema) return;
      const completion = snippetCompletion(keywordCase === "lower" ? body.toLowerCase() : body, { label });
      if (typeof completion.apply !== "function") return;
      completion.apply(view, completion, position, position);
      view.focus();
    },
  }));
}
