// What the web client makes of the forms for collections and indexes, for mongo_forms.rs.
// The rules are those of MongoCreateCollectionDialog.vue and
// useSidebarDatabaseSpecificMutationRuntime.ts. See build-mongo.mjs.
import {
  buildMongoCreateCollectionRequest,
  buildMongoCreateIndexRequest,
  mergeExtraOptionsIntoRequest,
  mongoCreateCollectionPreview,
  mongoCreateIndexFormFromRow,
  mongoCreateIndexPreview,
  mongoCreateIndexRequestFromSpec,
  mongoReplaceIndexPreview,
  preflightEditIndexSpec,
  snapshotMongoIndexSpec,
  toMongoIndexRow,
  type MongoCreateCollectionForm,
  type MongoCreateIndexForm,
  type MongoIndexSpecSnapshot,
  type MongoIndexSpecSource,
} from "@/lib/sidebar/mongoCollectionMutation";

const COLLECTION_COMPLAINTS: Record<string, string> = {
  required: "",
  dollar: "Collection names cannot contain $.",
  "null-char": "Collection names cannot contain the null character.",
  "system-prefix": "Names starting with system. are reserved by MongoDB.",
  "edge-dot": "Collection names cannot start or end with a dot.",
  "capped-size-required": "A capped collection needs a maximum size in bytes.",
  "capped-size-invalid": "Maximum size must be a whole number greater than 0.",
  "capped-max-invalid": "Maximum number of documents must be a whole number greater than 0.",
  "time-field-required": "A time series collection needs a time field.",
  "expire-invalid": "Expire after seconds must be a whole number greater than 0.",
  "validator-invalid": "The validator must be a JSON object.",
  "collation-locale-required": "Enter a collation locale.",
};

/** The command that makes a collection, and the same as the shell writes it. */
export function collectionRequest({ database, form }: { database: string; form: MongoCreateCollectionForm }) {
  const request = buildMongoCreateCollectionRequest(form);
  if (!request.valid) return { problem: COLLECTION_COMPLAINTS[request.error === "name" ? request.reason : request.error] };
  return { command: JSON.stringify({ create: request.name, ...request.options }), preview: mongoCreateCollectionPreview(database, request.name, request.options) };
}

/** The indexes of a collection as the manager lists them, with the form to edit each. */
export const indexRows = (specs: MongoIndexSpecSource[]) =>
  specs.map((source) => {
    const row = toMongoIndexRow(source);
    const { fields, ...form } = mongoCreateIndexFormFromRow(row);
    return { ...row, spec: snapshotMongoIndexSpec(source), form: { ...form, fields: fields.map(({ path, type }) => ({ path, type })) } };
  });

const INDEX_COMPLAINTS = {
  "field-required": "Select or enter a field for every index row.",
  "ttl-invalid": "Expire after must be a whole number of seconds.",
  "filter-invalid": 'Partial filter must be an object, for example { "status": "active" }.',
  "bucket-size-invalid": "Bucket size must be a whole number.",
};

interface IndexRequest {
  database: string;
  collection: string;
  form: MongoCreateIndexForm;
  /** The index that is rebuilt, as it was when it was opened. */
  original: MongoIndexSpecSnapshot | null;
}

/** What makes an index, and what makes the one it replaces again should that fail. */
export function indexRequest({ database, collection, form, original }: IndexRequest) {
  const request = buildMongoCreateIndexRequest(form);
  if (!request.valid) return { problem: request.error === "field-duplicate" ? `Duplicate field name: ${request.field}` : INDEX_COMPLAINTS[request.error] };
  if (!original) return { keys: request.keysJson, options: request.optionsJson, preview: mongoCreateIndexPreview(database, collection, request.keysJson, request.optionsJson) };
  const { keysJson, optionsJson } = mergeExtraOptionsIntoRequest(request, original.extraOptions);
  const back = mongoCreateIndexRequestFromSpec(original);
  return { keys: keysJson, options: optionsJson, preview: mongoReplaceIndexPreview(database, collection, original.name, keysJson, optionsJson), back: { keys: back.keysJson, options: back.optionsJson } };
}

/** Why an index cannot be replaced, when it is no longer as it was. */
export function indexChanged({ specs, original }: { specs: MongoIndexSpecSource[]; original: MongoIndexSpecSnapshot }) {
  const found = preflightEditIndexSpec(specs, original);
  if (found.safe) return null;
  return found.reason === "not-found"
    ? `Index "${original.name}" no longer exists on the server. The list may be stale — refresh and try again.`
    : `Index "${original.name}" was modified by another session since the dialog was opened. Refresh the list and retry.`;
}
