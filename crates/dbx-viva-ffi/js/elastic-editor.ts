// What the web client makes of the requests in an editor of Elasticsearch, for
// elastic_editor.rs. See build-mongo.mjs. Places in a text are in UTF-16 units.
import {
  buildElasticsearchCompletionItemsFromContext,
  elasticsearchCompletionNeedsFields,
  flattenElasticsearchMappingFields,
  getElasticsearchCompletionContext,
  shouldAutoOpenElasticsearchCompletion,
} from "@/lib/elasticsearch/elasticsearchCompletion";
import { detectAndFormatElasticsearchRequests } from "@/lib/elasticsearch/elasticsearchFormatter";
import { parseElasticsearchProfile } from "@/lib/elasticsearch/elasticsearchProfile";
import { isDangerousCouchDbRequest } from "@/lib/couchdb/couchdbRequestRisk";
import { isDangerousSolrRequest } from "@/lib/solr/solrRequestRisk";
import type { DatabaseType } from "@/types/database";
import { elasticsearchRestRequestRanges, parseElasticsearchRestRequestTarget } from "@/lib/sql/sqlStatementRanges";

const KIND: DatabaseType = "elasticsearch";

/** A text for a server, Elasticsearch when it is not told. */
interface Text {
  text: string;
  kind?: DatabaseType;
}

// As isDangerousElasticsearchRequest of useSqlExecution.ts, which does not export it.
const TRANSIENT_DELETES = [/^\/_search\/scroll\/?$/i, /^\/_pit\/?$/i, /^\/_async_search\/[^/?]+\/?$/i];
const DESTRUCTIVE_POSTS = [/(?:^|\/)_(?:delete_by_query|update_by_query|bulk)(?:\/|$)/i, /^\/_reindex(?:\/|$)/i, /^\/_aliases(?:\/|$)/i, /\/_restore(?:\/|$)/i];

function dangerous(request: string, kind: DatabaseType): boolean {
  const target = parseElasticsearchRestRequestTarget(request);
  if (!target) return false;
  if (kind === "couchdb") return isDangerousCouchDbRequest(target.method, target.path);
  if (kind === "solr") return isDangerousSolrRequest(target.method, target.path);
  const path = target.path.split("?", 1)[0]!.replace(/\/+$/, "") || "/";
  if (target.method === "DELETE") return !TRANSIENT_DELETES.some((pattern) => pattern.test(path));
  if (target.method === "PUT" || target.method === "PATCH") return true;
  return target.method === "POST" && DESTRUCTIVE_POSTS.some((pattern) => pattern.test(path));
}

/** The requests of a text; none when it is SQL. */
export const elasticRequests = ({ text, kind = KIND }: Text) => elasticsearchRestRequestRanges(text, kind).map(({ from, to, sql }) => ({ from, to, dangerous: dangerous(sql, kind) }));

/**
 * Where the JSON of the requests is, each line of a _bulk by itself. As
 * elasticsearchJsonBodyRanges, which comes with the parsers of CodeMirror.
 */
export function elasticBodies({ text, kind = KIND }: Text) {
  const bodies: [number, number][] = [];
  for (const request of elasticsearchRestRequestRanges(text, kind)) {
    const header = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD)\s+(\S+)\s*/i.exec(request.sql);
    if (!header || request.from + header[0].length >= request.to) continue;
    let from = request.from + header[0].length;
    if (!/(?:^|\/)(?:_bulk|_msearch)(?:\/template)?(?:\?|$)/.test(header[1]!)) {
      bodies.push([from, request.to]);
      continue;
    }
    for (const line of text.slice(from, request.to).split("\n")) {
      if (line.trim()) bodies.push([from, from + line.trimEnd().length]);
      from += line.length + 1;
    }
  }
  return bodies;
}

/** The requests laid out, or why not. The caret stays before the character it is before. */
export function elasticLayout({ sql, anchor, head, settings, kind = KIND }: { sql: string; kind?: DatabaseType; anchor: number; head: number; settings?: { sqlFormatter?: { tabWidth?: number } | null } }) {
  const laid = detectAndFormatElasticsearchRequests(sql, kind, settings?.sqlFormatter?.tabWidth ?? 2);
  if (laid.kind === "not-elasticsearch") return null;
  if (laid.kind === "unsupported") return { unsupported: true };
  const text = laid.formatted;
  if (anchor !== head) return { text, anchor: 0, head: text.length };
  let after = sql.slice(head).replace(/\s/g, "").length;
  let at = text.length;
  while (after > 0 && at > 0) if (/\S/.test(text[--at]!)) after--;
  return { text, anchor: at, head: at };
}

interface Place {
  text: string;
  cursor: number;
  /** The user wants to know, and not because of something typed. */
  asked: boolean;
  known?: { indices?: string[]; mapping?: unknown };
}

/** What has to be known to complete at a place. */
export function elasticWants({ text, cursor, asked }: Place) {
  if (!asked && !shouldAutoOpenElasticsearchCompletion(text, cursor)) return null;
  const context = getElasticsearchCompletionContext(text, cursor);
  return { indices: context.mode === "path", index: elasticsearchCompletionNeedsFields(context) ? (context.index ?? null) : null };
}

/** What can be typed at a place. */
export function elasticOffer({ text, cursor, known }: Place) {
  const context = getElasticsearchCompletionContext(text, cursor);
  const items = buildElasticsearchCompletionItemsFromContext(context, { indices: known?.indices, fields: known?.mapping ? flattenElasticsearchMappingFields(known.mapping) : undefined });
  const matches = [...items].sort((a, b) => b.boost - a.boost || (a.sortText ?? a.label).localeCompare(b.sortText ?? b.label));
  return {
    from: context.from,
    items: matches.map((item) => ({
      label: item.label,
      detail: item.detail ?? "",
      type: item.type,
      apply: item.apply ?? item.label,
      to: item.replaceClosingQuote && text[cursor] === item.replaceClosingQuote ? cursor + 1 : cursor,
    })),
  };
}

/** The timing tree of a search that was profiled, or null. */
export const elasticProfile = ({ body }: { body: string }) => parseElasticsearchProfile(body)?.shards ?? null;
