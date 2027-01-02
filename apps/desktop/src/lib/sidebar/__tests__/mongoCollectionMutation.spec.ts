import { describe, expect, it } from "vitest";
import {
  buildMongoCreateCollectionRequest,
  defaultMongoCreateCollectionForm,
  type MongoCreateCollectionForm,
  mongoCollectionNameError,
  buildMongoCreateIndexRequest,
  isCloneableMongoCollection,
  isProtectedMongoIndex,
  isRenamableMongoCollection,
  mergeExtraOptionsIntoRequest,
  mongoCollectionKindFromNode,
  mongoCollectionTableTypeFromNode,
  mongoCollectionStructurePreview,
  mongoCloneCollectionPreview,
  mongoCreateCollectionPreview,
  mongoCreateDatabasePreview,
  mongoCreateIndexFormFromRow,
  mongoCreateIndexRequestFromSpec,
  mongoCreateIndexPreview,
  mongoDropCollectionPreview,
  mongoDropAllIndexesPreview,
  mongoDropIndexFailureCount,
  mongoDropIndexPreview,
  mongoIndexKeyLabel,
  mongoRenameCollectionPreview,
  mongoReplaceIndexPreview,
  preflightEditIndexSpec,
  snapshotMongoIndexSpec,
  toMongoCollectionKind,
  toMongoIndexRow,
  visibleMongoCollections,
  type MongoCreateIndexForm,
  type MongoIndexSpecSource,
} from "../mongoCollectionMutation";

function indexForm(fields: MongoCreateIndexForm["fields"], options: Partial<Omit<MongoCreateIndexForm, "fields">> = {}): MongoCreateIndexForm {
  return { name: "", unique: false, sparse: false, expireAfterSeconds: "", partialFilterExpression: "", background: false, bucketSize: "", ...options, fields };
}

function serverIndexSpec(overrides: Partial<MongoIndexSpecSource> = {}): MongoIndexSpecSource {
  return {
    name: "email_1",
    keys: [{ field: "email", direction: "1" }],
    is_unique: false,
    is_primary: false,
    is_sparse: true,
    expire_after_seconds: 3600,
    partial_filter_expression: '{"archived":false}',
    background: false,
    bucket_size: null,
    hidden: false,
    properties_complete: true,
    extra_options: '{"collation":{"locale":"en"}}',
    ...overrides,
  };
}

describe("isRenamableMongoCollection", () => {
  it("allows ordinary collections and defaults", () => {
    expect(isRenamableMongoCollection("users")).toBe(true);
    expect(isRenamableMongoCollection("users", "collection")).toBe(true);
  });

  it("rejects views, time-series collections, and system namespaces", () => {
    expect(isRenamableMongoCollection("users_view", "view")).toBe(false);
    expect(isRenamableMongoCollection("metrics", "timeseries")).toBe(false);
    expect(isRenamableMongoCollection("system.views", "collection")).toBe(false);
  });
});

describe("isCloneableMongoCollection", () => {
  it("allows ordinary collections only", () => {
    expect(isCloneableMongoCollection("users")).toBe(true);
    expect(isCloneableMongoCollection("report_view", "view")).toBe(false);
    expect(isCloneableMongoCollection("metrics", "timeseries")).toBe(false);
    expect(isCloneableMongoCollection("system.users")).toBe(false);
  });
});

describe("mongoCollectionKindFromNode", () => {
  it("reads collectionKind from node meta without using SQL tableType", () => {
    expect(mongoCollectionKindFromNode({ meta: { collectionKind: "view" } })).toBe("view");
    expect(mongoCollectionKindFromNode({ meta: { collectionKind: "timeseries" } })).toBe("timeseries");
    expect(mongoCollectionKindFromNode({ meta: { collectionKind: "collection" } })).toBe("collection");
    expect(mongoCollectionKindFromNode({})).toBe("collection");
  });

  it("maps collection kinds to data-tab table types", () => {
    expect(mongoCollectionTableTypeFromNode({ meta: { collectionKind: "collection" } })).toBe("TABLE");
    expect(mongoCollectionTableTypeFromNode({ meta: { collectionKind: "view" } })).toBe("VIEW");
    expect(mongoCollectionTableTypeFromNode({ meta: { collectionKind: "timeseries" } })).toBe("TIMESERIES");
  });
});

describe("toMongoCollectionKind", () => {
  it("normalizes wire kinds", () => {
    expect(toMongoCollectionKind("view")).toBe("view");
    expect(toMongoCollectionKind("timeseries")).toBe("timeseries");
    expect(toMongoCollectionKind("bucket")).toBe("collection");
    expect(toMongoCollectionKind(undefined)).toBe("collection");
  });
});

describe("visibleMongoCollections", () => {
  it("hides GridFS buckets and their backing collections", () => {
    expect(
      visibleMongoCollections([
        { name: "users", kind: "collection" },
        { name: "fs", kind: "bucket", bucketName: "fs" },
        { name: "fs.files", kind: "collection" },
        { name: "fs.chunks", kind: "collection" },
        { name: "reports", kind: "view" },
      ]).map((collection) => collection.name),
    ).toEqual(["users", "reports"]);
  });
});

describe("isProtectedMongoIndex", () => {
  it("protects the default index by name or primary metadata", () => {
    expect(isProtectedMongoIndex({ name: "_id_", is_primary: false })).toBe(true);
    expect(isProtectedMongoIndex({ name: "unexpected", is_primary: true })).toBe(true);
    expect(isProtectedMongoIndex({ name: "email_1", is_primary: false })).toBe(false);
  });
});

describe("mongo shell previews", () => {
  it("shows the initialization collection used to materialize a database", () => {
    expect(mongoCreateDatabasePreview('app "primary"')).toBe('db.getSiblingDB("app \\"primary\\"").createCollection("dbx_init");');
  });

  it("previews createCollection with exact JSON quoting for special characters", () => {
    expect(mongoCreateCollectionPreview("app", "logs")).toBe('db.getSiblingDB("app").createCollection("logs");');
    expect(mongoCreateCollectionPreview('ap"p', ' log"s ')).toBe('db.getSiblingDB("ap\\"p").createCollection(" log\\"s ");');
    expect(mongoCreateCollectionPreview("应用", "订单.明细")).toBe('db.getSiblingDB("应用").createCollection("订单.明细");');
  });

  it("preserves identifier whitespace in rename preview", () => {
    expect(mongoRenameCollectionPreview("app", " users ", " renamed ")).toBe('db.getSiblingDB("app").getCollection(" users ").renameCollection(" renamed ")');
  });

  it("describes the version-compatible clone primitives", () => {
    expect(mongoCloneCollectionPreview("app", " users ", " users_backup ")).toBe(
      "// DBX copies collection options, documents, and non-_id indexes.\n" +
        'db.getSiblingDB("app").createCollection(" users_backup ", /* source options */);\n' +
        'db.getSiblingDB("app").getCollection(" users ").find({}).forEach(function (document) { db.getSiblingDB("app").getCollection(" users_backup ").insertOne(document); });\n' +
        "// Recreate source indexes except the target's automatic _id index.",
    );
  });

  it("builds drop previews with database scope", () => {
    expect(mongoDropCollectionPreview("app", "users")).toBe('db.getSiblingDB("app").getCollection("users").drop()');
    expect(mongoDropIndexPreview("app", "users", "idx_name")).toBe('db.getSiblingDB("app").getCollection("users").dropIndex("idx_name")');
    expect(mongoDropAllIndexesPreview("app", "users")).toBe('db.getSiblingDB("app").getCollection("users").dropIndexes()');
  });

  it("counts per-index failures in partial batch results", () => {
    expect(mongoDropIndexFailureCount({})).toBe(0);
    expect(mongoDropIndexFailureCount({ failures: [{ name: "missing_1", message: "index not found" }] })).toBe(1);
  });

  it("builds a create-index request and shell preview from the visual form", () => {
    const request = buildMongoCreateIndexRequest(
      indexForm(
        [
          { id: 1, path: "email", type: "1" },
          { id: 2, path: "createdAt", type: "-1" },
        ],
        { name: "email_created_at", unique: true, sparse: true },
      ),
    );

    expect(request).toMatchObject({
      valid: true,
      keysJson: '{"email":1,"createdAt":-1}',
      optionsJson: '{"name":"email_created_at","unique":true,"sparse":true}',
    });
    if (!request.valid) throw new Error("expected valid index form");
    expect(mongoCreateIndexPreview("app", "users", request.keysJson, request.optionsJson)).toBe('db.getSiblingDB("app").getCollection("users").createIndex({"email":1,"createdAt":-1}, {"name":"email_created_at","unique":true,"sparse":true})');
  });

  it("keeps visual compound-field order, including integer-like names", () => {
    const request = buildMongoCreateIndexRequest(
      indexForm([
        { id: 1, path: "10", type: "1" },
        { id: 2, path: "2", type: "-1" },
      ]),
    );

    if (!request.valid) throw new Error("expected valid index form");
    expect(request.optionsJson).toBeUndefined();
    expect(mongoCreateIndexPreview("app", "events", request.keysJson, request.optionsJson)).toBe('db.getSiblingDB("app").getCollection("events").createIndex({"10":1,"2":-1})');
  });

  it("serializes MongoDB-specific key types without exposing JSON inputs", () => {
    const request = buildMongoCreateIndexRequest(
      indexForm([
        { id: 1, path: "content", type: "text" },
        { id: 2, path: "location", type: "2dsphere" },
      ]),
    );

    expect(request).toEqual({ valid: true, keysJson: '{"content":"text","location":"2dsphere"}', optionsJson: undefined });
  });

  it("requires every field and rejects duplicate field paths", () => {
    expect(buildMongoCreateIndexRequest(indexForm([]))).toEqual({ valid: false, error: "field-required" });
    expect(buildMongoCreateIndexRequest(indexForm([{ id: 1, path: "  ", type: "1" }]))).toEqual({ valid: false, error: "field-required" });
    expect(
      buildMongoCreateIndexRequest(
        indexForm([
          { id: 1, path: "email", type: "1" },
          { id: 2, path: "email", type: "-1" },
        ]),
      ),
    ).toEqual({ valid: false, error: "field-duplicate", field: "email" });
  });

  it("emits TTL and partial-filter options in a stable order", () => {
    const request = buildMongoCreateIndexRequest(
      indexForm([{ id: 1, path: "createdAt", type: "1" }], {
        name: "ttl_idx",
        unique: true,
        sparse: true,
        expireAfterSeconds: "3600",
        partialFilterExpression: '{"archived":false}',
      }),
    );

    expect(request).toEqual({
      valid: true,
      keysJson: '{"createdAt":1}',
      optionsJson: '{"name":"ttl_idx","unique":true,"sparse":true,"expireAfterSeconds":3600,"partialFilterExpression":{"archived":false}}',
    });
  });

  it("keeps a zero-second TTL distinct from an empty box", () => {
    const withZero = buildMongoCreateIndexRequest(indexForm([{ id: 1, path: "createdAt", type: "1" }], { expireAfterSeconds: "0" }));
    expect(withZero).toEqual({ valid: true, keysJson: '{"createdAt":1}', optionsJson: '{"expireAfterSeconds":0}' });

    const withBlank = buildMongoCreateIndexRequest(indexForm([{ id: 1, path: "createdAt", type: "1" }], { expireAfterSeconds: "   " }));
    expect(withBlank).toEqual({ valid: true, keysJson: '{"createdAt":1}', optionsJson: undefined });
  });

  it("passes legacy options through only when enabled", () => {
    const request = buildMongoCreateIndexRequest(indexForm([{ id: 1, path: "email", type: "1" }], { background: true, bucketSize: "10" }));
    expect(request).toEqual({ valid: true, keysJson: '{"email":1}', optionsJson: '{"background":true,"bucketSize":10}' });
  });

  it("rejects a non-numeric TTL, a bad bucket size, and a non-object filter", () => {
    expect(buildMongoCreateIndexRequest(indexForm([{ id: 1, path: "a", type: "1" }], { expireAfterSeconds: "-5" }))).toEqual({ valid: false, error: "ttl-invalid" });
    expect(buildMongoCreateIndexRequest(indexForm([{ id: 1, path: "a", type: "1" }], { expireAfterSeconds: "1.5" }))).toEqual({ valid: false, error: "ttl-invalid" });
    expect(buildMongoCreateIndexRequest(indexForm([{ id: 1, path: "a", type: "1" }], { bucketSize: "abc" }))).toEqual({ valid: false, error: "bucket-size-invalid" });
    expect(buildMongoCreateIndexRequest(indexForm([{ id: 1, path: "a", type: "1" }], { partialFilterExpression: "{not valid" }))).toEqual({ valid: false, error: "filter-invalid" });
    expect(buildMongoCreateIndexRequest(indexForm([{ id: 1, path: "a", type: "1" }], { partialFilterExpression: "[1,2]" }))).toEqual({ valid: false, error: "filter-invalid" });
  });

  it("reports a missing field before a malformed option", () => {
    expect(buildMongoCreateIndexRequest(indexForm([{ id: 1, path: "", type: "1" }], { expireAfterSeconds: "nope" }))).toEqual({ valid: false, error: "field-required" });
  });
});

describe("mongoIndexKeyLabel", () => {
  it("maps sort directions to readable labels and passes other types through", () => {
    expect(mongoIndexKeyLabel(1)).toBe("ASC");
    expect(mongoIndexKeyLabel("1")).toBe("ASC");
    expect(mongoIndexKeyLabel(-1)).toBe("DESC");
    expect(mongoIndexKeyLabel("-1")).toBe("DESC");
    expect(mongoIndexKeyLabel("text")).toBe("text");
    expect(mongoIndexKeyLabel(undefined)).toBe("");
  });
});

describe("toMongoIndexRow", () => {
  it("describes compound keys from a spec with directions", () => {
    expect(
      toMongoIndexRow({
        name: "account_created",
        keys: [
          { field: "account", direction: "1" },
          { field: "createTime", direction: "-1" },
        ],
      }),
    ).toEqual({
      name: "account_created",
      keys: "account ASC, createTime DESC",
      isUnique: false,
      isProtected: false,
      isSparse: false,
      expireAfterSeconds: undefined,
      partialFilterExpression: undefined,
      background: false,
      bucketSize: undefined,
      hidden: false,
      propertiesComplete: true,
      extraOptions: undefined,
    });
  });

  it("keeps non-numeric directions literal", () => {
    expect(
      toMongoIndexRow({
        name: "content_text",
        keys: [{ field: "content", direction: "text" }],
      }).keys,
    ).toBe("content text");
  });

  it("maps spec properties and flags the default index as protected", () => {
    const row = toMongoIndexRow({
      name: "_id_",
      keys: [{ field: "_id", direction: "1" }],
      is_unique: true,
      is_primary: true,
      is_sparse: true,
      expire_after_seconds: 3600,
      partial_filter_expression: '{"archived":false}',
      background: true,
      bucket_size: 32,
      hidden: true,
      properties_complete: true,
      extra_options: '{"collation":{"locale":"en"}}',
    });

    expect(row.isProtected).toBe(true);
    expect(row.isSparse).toBe(true);
    expect(row.expireAfterSeconds).toBe(3600);
    expect(row.partialFilterExpression).toBe('{"archived":false}');
    expect(row.background).toBe(true);
    expect(row.bucketSize).toBe(32);
    expect(row.hidden).toBe(true);
    expect(row.propertiesComplete).toBe(true);
    expect(row.extraOptions).toBe('{"collation":{"locale":"en"}}');
  });

  it("exposes the Legacy Agent's incomplete property set", () => {
    const row = toMongoIndexRow({ name: "email_1", keys: [{ field: "email", direction: "1" }], properties_complete: false });

    expect(row.propertiesComplete).toBe(false);
    expect(row.isSparse).toBe(false);
    expect(row.expireAfterSeconds).toBeUndefined();
  });
});

describe("mongoCreateIndexFormFromRow", () => {
  it("parses compound keys back into form fields with directions", () => {
    const row = toMongoIndexRow({
      name: "account_created",
      keys: [
        { field: "account", direction: "1" },
        { field: "createTime", direction: "-1" },
      ],
    });
    const form = mongoCreateIndexFormFromRow(row);

    expect(form.name).toBe("account_created");
    expect(form.fields).toEqual([
      { id: 1, path: "account", type: "1" },
      { id: 2, path: "createTime", type: "-1" },
    ]);
  });

  it("round-trips non-numeric key types through the label parser", () => {
    const row = toMongoIndexRow({ name: "content_text", keys: [{ field: "content", direction: "text" }] });
    const form = mongoCreateIndexFormFromRow(row);

    expect(form.fields).toEqual([{ id: 1, path: "content", type: "text" }]);
  });

  it("maps every option field back onto the form", () => {
    const row = toMongoIndexRow({
      name: "ttl_idx",
      keys: [{ field: "createdAt", direction: "1" }],
      is_unique: true,
      is_sparse: true,
      expire_after_seconds: 3600,
      partial_filter_expression: '{"archived":false}',
      background: true,
      bucket_size: 32,
    });
    const form = mongoCreateIndexFormFromRow(row);

    expect(form.unique).toBe(true);
    expect(form.sparse).toBe(true);
    expect(form.expireAfterSeconds).toBe("3600");
    expect(form.partialFilterExpression).toBe('{"archived":false}');
    expect(form.background).toBe(true);
    expect(form.bucketSize).toBe("32");
  });

  it("falls back to one ascending field when the keys description is empty", () => {
    const row = toMongoIndexRow({ name: "empty" });
    const form = mongoCreateIndexFormFromRow(row);

    expect(form.fields).toEqual([{ id: 1, path: "", type: "1" }]);
  });
});

describe("mongoReplaceIndexPreview", () => {
  it("joins the drop and create commands for review", () => {
    const preview = mongoReplaceIndexPreview("app", "users", "email_1", '{"email":1}', '{"unique":true}');
    const drop = mongoDropIndexPreview("app", "users", "email_1");
    const create = mongoCreateIndexPreview("app", "users", '{"email":1}', '{"unique":true}');

    expect(preview).toBe(`${drop}\n${create}`);
    expect(preview).toContain('dropIndex("email_1")');
    expect(preview).toContain('createIndex({"email":1}, {"unique":true})');
  });
});

describe("mongoCreateIndexFormFromRow hidden", () => {
  it("preserves the hidden flag from the row", () => {
    const row = toMongoIndexRow({ name: "hidden_idx", keys: [{ field: "x", direction: "1" }], hidden: true });
    const form = mongoCreateIndexFormFromRow(row);
    expect(form.hidden).toBe(true);
  });

  it("defaults hidden to false when the row does not report it", () => {
    const row = toMongoIndexRow({ name: "visible_idx", keys: [{ field: "x", direction: "1" }] });
    const form = mongoCreateIndexFormFromRow(row);
    expect(form.hidden).toBe(false);
  });
});

describe("buildMongoCreateIndexRequest hidden", () => {
  it("emits hidden:true when the form sets it", () => {
    const request = buildMongoCreateIndexRequest(indexForm([{ id: 1, path: "x", type: "1" }], { hidden: true }));
    expect(request).toEqual({ valid: true, keysJson: '{"x":1}', optionsJson: '{"hidden":true}' });
  });

  it("omits hidden when the form leaves it false", () => {
    const request = buildMongoCreateIndexRequest(indexForm([{ id: 1, path: "x", type: "1" }], { hidden: false }));
    expect(request).toEqual({ valid: true, keysJson: '{"x":1}', optionsJson: undefined });
  });
});

describe("mergeExtraOptionsIntoRequest", () => {
  it("merges collation and wildcardProjection from extraOptions into the request", () => {
    const request = { valid: true as const, keysJson: '{"x":1}', optionsJson: '{"name":"x_1"}' };
    const extra = '{"collation":{"locale":"en"},"wildcardProjection":{"x":1}}';
    const merged = mergeExtraOptionsIntoRequest(request, extra);
    const parsed = JSON.parse(merged.optionsJson!);
    expect(parsed.collation).toEqual({ locale: "en" });
    expect(parsed.wildcardProjection).toEqual({ x: 1 });
    expect(parsed.name).toBe("x_1");
  });

  it("form options take precedence over extraOptions for the same key", () => {
    const request = { valid: true as const, keysJson: '{"x":1}', optionsJson: '{"name":"renamed"}' };
    const extra = '{"name":"original","weights":{"content":2}}';
    const merged = mergeExtraOptionsIntoRequest(request, extra);
    const parsed = JSON.parse(merged.optionsJson!);
    expect(parsed.name).toBe("renamed");
    expect(parsed.weights).toEqual({ content: 2 });
  });

  it("filters out a stray key field from extraOptions", () => {
    const request = { valid: true as const, keysJson: '{"x":1}', optionsJson: undefined };
    const extra = '{"key":{"y":1},"collation":{"locale":"ja"}}';
    const merged = mergeExtraOptionsIntoRequest(request, extra);
    const parsed = JSON.parse(merged.optionsJson!);
    expect(parsed.key).toBeUndefined();
    expect(parsed.collation).toEqual({ locale: "ja" });
  });

  it("falls back to the form-only request when extraOptions is malformed", () => {
    const request = { valid: true as const, keysJson: '{"x":1}', optionsJson: '{"unique":true}' };
    const merged = mergeExtraOptionsIntoRequest(request, "{not valid json");
    expect(merged.optionsJson).toBe('{"unique":true}');
  });

  it("returns the form request unchanged when extraOptions is empty", () => {
    const request = { valid: true as const, keysJson: '{"x":1}', optionsJson: '{"unique":true}' };
    const merged = mergeExtraOptionsIntoRequest(request, "");
    expect(merged.optionsJson).toBe('{"unique":true}');
  });
});

describe("preflightEditIndexSpec", () => {
  it("reports safe when the complete normalized specification matches", () => {
    const original = snapshotMongoIndexSpec(serverIndexSpec());
    const current = serverIndexSpec({
      partial_filter_expression: '{ "archived": false }',
      extra_options: '{"collation":{"locale":"en"}}',
    });
    expect(preflightEditIndexSpec([current], original)).toEqual({ safe: true });
  });

  it("reports not-found when the index no longer exists", () => {
    const original = snapshotMongoIndexSpec(serverIndexSpec());
    expect(preflightEditIndexSpec([serverIndexSpec({ name: "other" })], original)).toEqual({ safe: false, reason: "not-found" });
  });

  it("reports stale when the keys have changed since the dialog was opened", () => {
    const original = snapshotMongoIndexSpec(serverIndexSpec());
    expect(preflightEditIndexSpec([serverIndexSpec({ keys: [{ field: "email", direction: "-1" }] })], original)).toEqual({ safe: false, reason: "stale" });
  });

  it("reports stale when the keys match but any complete option changed", () => {
    const original = snapshotMongoIndexSpec(serverIndexSpec());
    expect(preflightEditIndexSpec([serverIndexSpec({ is_unique: true, hidden: true })], original)).toEqual({ safe: false, reason: "stale" });
    expect(preflightEditIndexSpec([serverIndexSpec({ extra_options: '{"collation":{"locale":"fr"}}' })], original)).toEqual({ safe: false, reason: "stale" });
  });
});

describe("mongoCreateIndexRequestFromSpec", () => {
  it("builds a complete rollback request from the opening server specification", () => {
    const snapshot = snapshotMongoIndexSpec(
      serverIndexSpec({
        is_unique: true,
        background: true,
        bucket_size: 16,
        hidden: true,
        extra_options: '{"collation":{"locale":"en"},"wildcardProjection":{"email":1}}',
      }),
    );

    const request = mongoCreateIndexRequestFromSpec(snapshot);
    expect(request.keysJson).toBe('{"email":1}');
    expect(JSON.parse(request.optionsJson)).toEqual({
      collation: { locale: "en" },
      wildcardProjection: { email: 1 },
      name: "email_1",
      unique: true,
      sparse: true,
      expireAfterSeconds: 3600,
      partialFilterExpression: { archived: false },
      background: true,
      bucketSize: 16,
      hidden: true,
    });
  });
});

describe("create collection", () => {
  it("previews createCollection on the target database", () => {
    expect(mongoCreateCollectionPreview("app", 'orders "2026"')).toBe('db.getSiblingDB("app").createCollection("orders \\"2026\\"");');
  });

  it("flags names MongoDB rejects", () => {
    expect(mongoCollectionNameError("")).toBe("required");
    expect(mongoCollectionNameError("a$b")).toBe("dollar");
    expect(mongoCollectionNameError("a\0b")).toBe("null-char");
    expect(mongoCollectionNameError("system.users")).toBe("system-prefix");
    expect(mongoCollectionNameError(".orders")).toBe("edge-dot");
    expect(mongoCollectionNameError("orders.")).toBe("edge-dot");
    expect(mongoCollectionNameError("orders.archive")).toBeNull();
  });
});

describe("buildMongoCreateCollectionRequest", () => {
  const form = (patch: Partial<MongoCreateCollectionForm>): MongoCreateCollectionForm => ({ ...defaultMongoCreateCollectionForm(), name: "events", ...patch });

  it("creates a default collection without options", () => {
    expect(buildMongoCreateCollectionRequest(form({}))).toEqual({ valid: true, name: "events", options: {} });
  });

  it("builds capped, time series and clustered options", () => {
    expect(buildMongoCreateCollectionRequest(form({ kind: "capped", cappedSize: "1048576", cappedMax: "1000" }))).toEqual({ valid: true, name: "events", options: { capped: true, size: 1048576, max: 1000 } });
    expect(buildMongoCreateCollectionRequest(form({ kind: "timeseries", timeField: "ts", metaField: "device", granularity: "minutes", expireAfterSeconds: "86400" }))).toEqual({
      valid: true,
      name: "events",
      options: { timeseries: { timeField: "ts", metaField: "device", granularity: "minutes" }, expireAfterSeconds: 86400 },
    });
    expect(buildMongoCreateCollectionRequest(form({ kind: "clustered" }))).toEqual({ valid: true, name: "events", options: { clusteredIndex: { key: { _id: 1 }, unique: true } } });
  });

  it("only sends validation settings with a non-empty validator", () => {
    expect(buildMongoCreateCollectionRequest(form({ validator: "{}", validationLevel: "moderate" }))).toEqual({ valid: true, name: "events", options: {} });
    expect(buildMongoCreateCollectionRequest(form({ validator: '{"age": {"$gte": 0}}', validationAction: "warn" }))).toEqual({
      valid: true,
      name: "events",
      options: { validator: { age: { $gte: 0 } }, validationLevel: "strict", validationAction: "warn" },
    });
  });

  it("adds collation only when enabled", () => {
    expect(buildMongoCreateCollectionRequest(form({ useCollation: true, collationLocale: "th", collationStrength: "2", collationNumericOrdering: true }))).toEqual({
      valid: true,
      name: "events",
      options: { collation: { locale: "th", strength: 2, numericOrdering: true } },
    });
  });

  it("reports what is missing or invalid", () => {
    expect(buildMongoCreateCollectionRequest(form({ name: " " }))).toEqual({ valid: false, error: "name", reason: "required" });
    expect(buildMongoCreateCollectionRequest(form({ kind: "capped" }))).toEqual({ valid: false, error: "capped-size-required" });
    expect(buildMongoCreateCollectionRequest(form({ kind: "capped", cappedSize: "0" }))).toEqual({ valid: false, error: "capped-size-invalid" });
    expect(buildMongoCreateCollectionRequest(form({ kind: "timeseries" }))).toEqual({ valid: false, error: "time-field-required" });
    expect(buildMongoCreateCollectionRequest(form({ validator: "[1]" }))).toEqual({ valid: false, error: "validator-invalid" });
    expect(buildMongoCreateCollectionRequest(form({ useCollation: true, collationLocale: "" }))).toEqual({ valid: false, error: "collation-locale-required" });
  });

  it("previews the options passed to createCollection", () => {
    expect(mongoCreateCollectionPreview("app", "logs", { capped: true, size: 10 })).toBe('db.getSiblingDB("app").createCollection("logs", {\n  "capped": true,\n  "size": 10\n});');
  });
});

describe("mongoCollectionStructurePreview", () => {
  const reply = {
    name: 'a"b',
    options: JSON.stringify({ validator: { score: { $gt: { $numberLong: "9007199254740993" } } } }),
    indexes: [
      {
        keys: '{"z":{"$numberInt":"-1"},"a":{"$numberInt":"1"}}',
        options: JSON.stringify({ name: "z_a", partialFilterExpression: { when: { $gte: { $date: { $numberLong: "1730000000000" } } }, owner: { $oid: "507f1f77bcf86cd799439011" } } }),
      },
    ],
  };
  it("quotes names and parses canonical index options and compound keys without a JSON round trip", () => {
    const script = mongoCollectionStructurePreview("sample", 'a"b', reply);
    expect(script).toContain(String.raw`createCollection("a\"b", EJSON.parse(`);
    expect(script).toContain("9007199254740993");
    expect(script).toContain(`createIndex(EJSON.parse(${JSON.stringify(reply.indexes[0]!.keys)}, { relaxed: false }), EJSON.parse(${JSON.stringify(reply.indexes[0]!.options)}, { relaxed: false }));`);
  });
  it("refuses compound fields that mongosh would reorder and invalid key documents", () => {
    const build = (keys: string) => mongoCollectionStructurePreview("d", 'a"b', { ...reply, indexes: [{ keys, options: '{"name":"demo"}' }] });
    expect(build('{"z":{"$numberInt":"1"},"2":{"$numberInt":"-1"}}')).toBeUndefined();
    expect(build('{"2":{"$numberInt":"-1"},"z":{"$numberInt":"1"}}')).toContain("createIndex");
    for (const keys of ["{}", "[", "[]", "null"]) expect(build(keys)).toBeUndefined();
  });
  it("does not invent definitions for stale names or incomplete index metadata", () => {
    expect(mongoCollectionStructurePreview("d", "missing", reply)).toBeUndefined();
    expect(mongoCollectionStructurePreview("d", 'a"b', { ...reply, indexes: [{ keys: "", options: "{}" }] })).toBeUndefined();
    expect(mongoCollectionStructurePreview("d", "c", { name: "c", options: "{}", indexes: [] })).toBe('db.getSiblingDB("d").createCollection("c");');
  });
});
