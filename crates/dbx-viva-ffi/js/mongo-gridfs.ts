// What the web client makes of the conditions of its GridFS pages, for mongo_gridfs.rs.
// The rules are those of MongoBucketBrowser.vue and MongoGridFsBrowser.vue. See
// build-mongo.mjs.
import { currentDocumentFilterJson, currentDocumentSortJson, type DocumentFilterRule } from "@/lib/app/documentStoreProvider";
import { buildGridFsFilesStructuredFilter, currentGridFsBucketSort, gridFsFilesQueryPreview, parseGridFsBucketSort } from "@/lib/document/gridFsBrowser";
import { parseMongoSortInput } from "@/lib/document/documentConditionSync";

interface FilesQuery {
  bucket: string;
  filter: string;
  sort: string;
  /** Of the filter builder, once they are applied. */
  rules: DocumentFilterRule[] | null;
}

/** The query for the files of a bucket, as the shell writes it, and the field it sorts by. */
export function filesQuery({ bucket, filter, sort, rules }: FilesQuery) {
  try {
    const filterJson = currentDocumentFilterJson(filter, rules && buildGridFsFilesStructuredFilter(rules), "mongodb");
    const sortJson = currentDocumentSortJson(sort);
    const by = parseMongoSortInput(sort);
    return {
      filter: filterJson,
      sort: sortJson,
      preview: gridFsFilesQueryPreview({ bucket, filterJson, sortJson }),
      sortedBy: by?.length === 1 ? { column: by[0].columnName, descending: by[0].direction === "desc" } : undefined,
    };
  } catch (error) {
    return { problem: (error as Error).message, preview: gridFsFilesQueryPreview({ bucket, filterJson: filter.trim() || "{}", sortJson: sort.trim() || undefined }) };
  }
}

export function bucketsQuery({ sort }: { sort: string }) {
  try {
    const by = parseGridFsBucketSort(sort);
    return { sort: currentGridFsBucketSort(sort), sortedBy: by ? { column: by.field, descending: by.direction === "desc" } : undefined };
  } catch (error) {
    return { problem: (error as Error).message };
  }
}
