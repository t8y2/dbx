import { resolvePlDebugAnonymousBlockText } from "@/lib/debug/plDebugAnonymousBlock";
import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";
import type { SqlSemanticToken } from "@/lib/sql/semantic/types";

interface NamedTarget {
  schema?: string;
  objectType: string;
  objectName: string;
  packageName?: string;
}

export interface PlDebugEditorInput {
  documentText: string;
  selection: { from: number; to: number; head: number };
  schema?: string;
  objectSource?: { schema?: string; name: string; objectType: string };
}

type EditorTarget = { ok: true; target: NamedTarget & { source?: string }; packageSourceKind?: "PACKAGE" | "PACKAGE_BODY" } | { ok: false; reason: "empty" | "declaration" | "context" };

function identifier(token?: SqlSemanticToken): string | undefined {
  if (token?.kind === "word") return token.text.toUpperCase();
  if (token?.kind === "quoted_identifier" && token.quote === '"' && token.closed !== false) return token.text.slice(1, -1).replaceAll('""', '"');
  return undefined;
}

export function resolvePlDebugEditorTarget(input: PlDebugEditorInput): EditorTarget {
  const { documentText, selection } = input;
  if (selection.from < 0 || selection.to < selection.from || selection.to > documentText.length || selection.head < selection.from || selection.head > selection.to) return { ok: false, reason: "declaration" };
  const selectedText = documentText.slice(selection.from, selection.to);
  const anonymous = resolvePlDebugAnonymousBlockText(selectedText, documentText);
  if (anonymous.ok) return { ok: true, target: { objectType: "ANONYMOUS", objectName: "", schema: input.schema, source: anonymous.source } };
  if (anonymous.reason === "empty") return { ok: false, reason: "empty" };
  const tokens = tokenizeSqlSemantic(documentText, "oracle").filter((token) => token.kind !== "comment");
  const word = (index: number, value: string) => tokens[index]?.kind === "word" && tokens[index].normalized === value;
  let index = 0;
  if (word(index, "create")) {
    index++;
    if (word(index, "or") && word(index + 1, "replace")) index += 2;
    if (word(index, "editionable") || word(index, "noneditionable")) index++;
  }
  const declarationStart = index;
  const packageHeader = word(index, "package");
  let objectType = tokens[index]?.normalized.toUpperCase();
  if (!packageHeader && objectType !== "PROCEDURE" && objectType !== "FUNCTION") return { ok: false, reason: "declaration" };
  index++;
  if (packageHeader && word(index, "body")) {
    objectType = "PACKAGE BODY";
    index++;
  }
  const nameToken = tokens[index++];
  let objectName = identifier(nameToken);
  if (!objectName) return { ok: false, reason: "declaration" };
  let schema: string | undefined;
  let finalNameToken = nameToken;
  if (tokens[index]?.text === ".") {
    schema = objectName;
    finalNameToken = tokens[index + 1];
    objectName = identifier(finalNameToken);
    index += 2;
    if (!objectName || tokens[index]?.text === ".") return { ok: false, reason: "declaration" };
  }
  const context = input.objectSource;
  const contextType = context?.objectType === "PACKAGE_BODY" ? "PACKAGE BODY" : context?.objectType.toUpperCase();
  if (context && (context.name !== objectName || contextType !== objectType || (schema && context.schema && schema !== context.schema))) return { ok: false, reason: "context" };
  schema ??= context?.schema ?? input.schema;
  const selectedName = (token: SqlSemanticToken) => (selection.from === selection.to ? selection.head >= token.span.start && selection.head <= token.span.end : selection.from >= token.span.start && selection.to <= token.span.end && selectedText.trim() === token.text);
  if (!packageHeader) {
    const wholeDocument = documentText.slice(0, selection.from).trim() === "" && documentText.slice(selection.to).trim() === "";
    if (selectedText.trim() && !selectedName(finalNameToken) && !wholeDocument) return { ok: false, reason: "declaration" };
    if (tokens.slice(skipRoutine(declarationStart)).some((token) => token.text !== "/")) return { ok: false, reason: "declaration" };
    return { ok: true, target: { schema, objectName, objectType: objectType! } };
  }

  // Parenthesis depth is only used for signatures. PL bodies are consumed by
  // their own BEGIN/END scopes so local routines never become package members.
  function skipBody(start: number): number {
    const scopes = ["begin"];
    for (let cursor = start + 1; cursor < tokens.length; cursor++) {
      const token = tokens[cursor];
      if (token.kind !== "word") continue;
      if (token.normalized === "end") {
        const suffix = tokens[cursor + 1];
        if (suffix?.kind === "word" && ["if", "loop", "case"].includes(suffix.normalized)) {
          if (scopes.pop() !== suffix.normalized) return tokens.length;
          cursor++;
        } else {
          const scope = scopes.pop();
          if (scope !== "begin" && scope !== "case") return tokens.length;
        }
        if (!scopes.length) {
          while (++cursor < tokens.length && tokens[cursor].text !== ";") {
            /* END may include the routine name. */
          }
          return cursor + 1;
        }
      } else if (["begin", "if", "loop", "case"].includes(token.normalized)) scopes.push(token.normalized);
    }
    return tokens.length;
  }
  function skipRoutine(start: number): number {
    let cursor = start + 2;
    for (; cursor < tokens.length; cursor++) {
      if (tokens[cursor].depth !== 0) continue;
      if (tokens[cursor].text === ";") return cursor + 1;
      if (word(cursor, "is") || word(cursor, "as")) break;
    }
    for (cursor++; cursor < tokens.length;) {
      if (tokens[cursor].depth !== 0) {
        cursor++;
        continue;
      }
      if (word(cursor, "procedure") || word(cursor, "function")) cursor = skipRoutine(cursor);
      else if (word(cursor, "begin")) return skipBody(cursor);
      else if (word(cursor, "language") || word(cursor, "external")) {
        while (cursor < tokens.length && tokens[cursor].text !== ";") cursor++;
        return cursor + 1;
      } else cursor++;
    }
    return tokens.length;
  }
  while (index < tokens.length && !word(index, "is") && !word(index, "as")) index++;
  for (index++; index < tokens.length;) {
    if (word(index, "begin") || word(index, "end")) break;
    if (tokens[index].depth === 0 && (word(index, "procedure") || word(index, "function"))) {
      const member = tokens[index + 1];
      const memberName = identifier(member);
      if (memberName && selectedName(member)) return { ok: true, target: { schema, packageName: objectName, objectName: memberName, objectType: tokens[index].normalized.toUpperCase() }, packageSourceKind: objectType === "PACKAGE BODY" ? "PACKAGE_BODY" : "PACKAGE" };
      index = skipRoutine(index);
    } else index++;
  }
  return { ok: false, reason: "declaration" };
}
