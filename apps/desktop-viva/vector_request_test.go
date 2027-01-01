package main

import (
	"strings"
	"testing"
)

func length(n int) *int { return &n }

func TestVectorRequests(t *testing.T) {
	milvus := &vectorCollection{databaseType: "milvus", database: "lab", id: "articles", fields: []vectorField{
		{Name: "key", Type: "VarChar", PrimaryKey: true}, {Name: "note", Type: "VarChar", Nullable: true},
		{Name: "sparse", Type: "SparseFloatVector", Computed: true}, {Name: "embedding", Type: "FloatVector", Dimension: length(2)},
	}}
	qdrant := &vectorCollection{databaseType: "qdrant", id: "odd name", dimension: length(3)}
	weaviate := &vectorCollection{databaseType: "weaviate", id: "Article"}
	chroma := &vectorCollection{databaseType: "chromadb", database: "default_database", id: "7f-1", dimension: length(1)}
	for _, c := range []struct {
		name   string
		made   string
		starts string
		has    []string
	}{
		{"qdrant browse", qdrant.request(vectorBrowse, "", 10, false), "POST /collections/odd%20name/points/scroll\n{\n  \"limit\": 100,\n", []string{`"with_vector": false`}},
		{"qdrant search", qdrant.request(vectorSearch, "", 5, false), "POST /collections/odd%20name/points/search\n", []string{"[\n    0.1,\n    0.2,\n    0.3\n  ]", `"limit": 5`}},
		{"qdrant typed", qdrant.request(vectorSearch, "[1, 2e3]", 5, false), "", []string{"1,\n    2e3\n"}},
		{"milvus browse", milvus.request(vectorBrowse, "", 10, true), "POST /v2/vectordb/entities/query\n{\n  \"dbName\": \"lab\",\n", []string{`"consistencyLevel": "Strong"`}},
		{"milvus upsert", milvus.request(vectorUpsert, "", 10, false), "", []string{"{\n      \"key\": \"x\",\n      \"embedding\": [\n        0.1,\n        0.2\n      ]\n    }"}},
		{"milvus delete", milvus.request(vectorDelete, "", 10, false), "", []string{`"filter": "key in [\"x\"]"`}},
		{"milvus search", milvus.request(vectorSearch, "", 10, false), "", []string{`"annsField": "embedding"`}},
		{"weaviate unknown", weaviate.request(vectorSearch, "", 10, false), "POST /v1/graphql\n", []string{"Article(limit: 10, nearVector: {vector: []})"}},
		{"weaviate delete", weaviate.request(vectorDelete, "", 10, false), "DELETE /v1/objects/{id}", nil},
		{"chroma get", chroma.request(vectorBrowse, "", 10, false), "POST /api/v2/tenants/default_tenant/databases/default_database/collections/7f-1/get\n", nil},
		{"chroma upsert", chroma.request(vectorUpsert, "", 10, false), "", []string{`"metadatas": [` + "\n    {}\n  ]"}},
	} {
		if !strings.HasPrefix(c.made, c.starts) {
			t.Errorf("%s starts with %q, want %q", c.name, c.made, c.starts)
		}
		for _, part := range c.has {
			if !strings.Contains(c.made, part) {
				t.Errorf("%s has no %q:\n%s", c.name, part, c.made)
			}
		}
	}
}

func TestMilvusSearchesAText(t *testing.T) {
	c := &vectorCollection{databaseType: "milvus", fields: []vectorField{{Name: "sparse", Type: "SparseFloatVector", Computed: true}}}
	for typed, want := range map[string]any{"": "x", "red shoes": "red shoes", `"quoted"`: "quoted", "[1]": "[1]"} {
		if got := c.milvusTerm(typed); got != want {
			t.Errorf("%q searches for %v, want %v", typed, got, want)
		}
	}
}
