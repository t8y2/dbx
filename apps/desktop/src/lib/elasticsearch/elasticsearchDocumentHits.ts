import { parseJsonPreservingLargeNumbers } from "@/lib/common/safeJsonFormat";

/** One search hit rendered in the Elasticsearch document split view. */
export interface ElasticsearchDocumentHit {
  /** Document identity shown in the result list, normally `_id`. */
  label: string;
  /** Index the hit came from, when the response carries `_index`. */
  index?: string;
  /** Complete record, keeping highlights, inner hits and large integers intact. */
  record: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse `hits.hits[]` out of a raw Elasticsearch `_search` response body.
 * Anything that is not a well-formed search response yields an empty list so
 * callers can fall back to the tabular result instead of rendering a blank pane.
 *
 * Only the raw response carries the complete hits (highlight, inner_hits, sort,
 * large integers); flattened table rows are not a source for this view.
 */
export function elasticsearchDocumentHitsFromBody(body: string | undefined | null): ElasticsearchDocumentHit[] {
  if (typeof body !== "string" || body.length === 0) return [];

  let parsed: unknown;
  try {
    parsed = parseJsonPreservingLargeNumbers(body);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || !isRecord(parsed.hits)) return [];

  const documents = parsed.hits.hits;
  if (!Array.isArray(documents)) return [];

  return documents.flatMap((hit, index): ElasticsearchDocumentHit[] => {
    if (!isRecord(hit)) return [];
    const id = typeof hit._id === "string" && hit._id ? hit._id : String(index + 1);
    const indexName = typeof hit._index === "string" && hit._index ? hit._index : undefined;
    // Keep the whole hit: `_source`, `highlight`, `inner_hits` and `sort` are
    // all part of what Kibana-style browsing shows.
    return [{ label: id, index: indexName, record: hit }];
  });
}
