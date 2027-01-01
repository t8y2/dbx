package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"slices"
	"strconv"
	"strings"
)

// The requests a page of vectors starts with, as VectorBrowser.vue writes them.

// vectorMode is what a request is for.
type vectorMode string

const (
	vectorBrowse vectorMode = "browse"
	vectorSearch vectorMode = "search"
	vectorUpsert vectorMode = "upsert"
	vectorDelete vectorMode = "delete"
)

// vectorField is a field of a collection of Milvus.
type vectorField struct {
	Name       string `json:"name"`
	Type       string `json:"dataType"`
	Dimension  *int   `json:"dimension"`
	PrimaryKey bool   `json:"primaryKey"`
	AutoID     bool   `json:"autoId"`
	Nullable   bool   `json:"nullable"`
	HasDefault bool   `json:"hasDefaultValue"`
	// Computed is filled by a function of the server, from a text.
	Computed bool `json:"isFunctionOutput"`
}

func (f *vectorField) kind() string   { return strings.ToLower(f.Type) }
func (f *vectorField) isVector() bool { return strings.HasSuffix(f.kind(), "vector") }

// vectorCollection is what requests need to know of a collection.
type vectorCollection struct {
	databaseType string
	database, id string
	tenant       string // of ChromaDB
	dimension    *int
	fields       []vectorField // of Milvus
}

// requestBody keeps the order its members were written in.
type requestBody []requestMember

type requestMember struct {
	name  string
	value any
}

func (o requestBody) MarshalJSON() ([]byte, error) {
	var text bytes.Buffer
	text.WriteByte('{')
	for i, member := range o {
		if i > 0 {
			text.WriteByte(',')
		}
		value, err := plainJSON(member.value)
		if err != nil {
			return nil, err
		}
		text.WriteString(quoted(member.name) + ":")
		text.Write(value)
	}
	text.WriteByte('}')
	return text.Bytes(), nil
}

// plainJSON leaves <, > and & as they are.
func plainJSON(value any) ([]byte, error) {
	var text bytes.Buffer
	encoder := json.NewEncoder(&text)
	encoder.SetEscapeHTML(false)
	err := encoder.Encode(value)
	return bytes.TrimSpace(text.Bytes()), err
}

// vectorRequest is a request with a body below its first line.
func vectorRequest(line string, body requestBody) string {
	text, _ := plainJSON(body) // it has nothing that cannot be written
	var laid bytes.Buffer
	_ = json.Indent(&laid, text, "", "  ")
	return line + "\n" + laid.String()
}

// searchField is the field of Milvus a search is in: one that takes vectors, if there is.
func (c *vectorCollection) searchField() *vectorField {
	for _, computed := range []bool{false, true} {
		if i := slices.IndexFunc(c.fields, func(f vectorField) bool { return f.isVector() && f.Computed == computed }); i >= 0 {
			return &c.fields[i]
		}
	}
	return nil
}

// dimensions is how long a vector of the collection is, or nil when that is not known.
func (c *vectorCollection) dimensions() *int {
	if field := c.searchField(); field != nil && field.Dimension != nil {
		return field.Dimension
	}
	return c.dimension
}

// sample is a vector for the user to replace.
func (c *vectorCollection) sample(dimension *int) []float64 {
	length := 4
	if dimension != nil {
		length = *dimension
	} else if known := c.dimensions(); known != nil {
		length = *known
	}
	vector := make([]float64, max(length, 1))
	for i := range vector {
		vector[i] = float64(i+1) / 10
	}
	return vector
}

// typedVector is the vector the user typed, or nil.
func typedVector(text string) []any {
	var vector []any
	decoder := json.NewDecoder(strings.NewReader(text))
	decoder.UseNumber() // as it was typed
	if decoder.Decode(&vector) != nil || decoder.More() || len(vector) == 0 {
		return nil
	}
	return vector
}

// vector is the vector to search for: the one typed, or a sample.
func (c *vectorCollection) vector(typed string) any {
	if vector := typedVector(typed); vector != nil {
		return vector
	}
	if c.databaseType == "weaviate" && c.dimensions() == nil {
		return []any{}
	}
	return c.sample(nil)
}

// usual is a value of a field of Milvus for the user to replace.
func (c *vectorCollection) usual(f *vectorField) any {
	length := 4
	if f.Dimension != nil {
		length = *f.Dimension
	} else if known := c.dimensions(); known != nil {
		length = *known
	}
	switch f.kind() {
	case "sparsefloatvector":
		return requestBody{{"0", 0.1}}
	case "binaryvector":
		bits := make([]int, max(length, 8))
		bits[0] = 1
		return bits
	case "int8vector":
		return slices.Repeat([]int{1}, max(length, 1))
	case "bool":
		return false
	case "int8", "int16", "int32", "int64":
		return 1
	case "float", "double":
		return 0.1
	case "json":
		return requestBody{}
	case "array":
		return []any{}
	case "geometry":
		return "POINT (0 0)"
	}
	if f.isVector() {
		return c.sample(f.Dimension)
	}
	return "x"
}

// request is what a mode starts with. fresh asks Milvus for what was just written.
func (c *vectorCollection) request(mode vectorMode, search string, top int, fresh bool) string {
	switch c.databaseType {
	case "milvus":
		return c.milvusRequest(mode, search, top, fresh)
	case "weaviate":
		return c.weaviateRequest(mode, search, top)
	case "chromadb":
		return c.chromaRequest(mode, search, top)
	}
	path := "/collections/" + encodeURLPart(c.id) + "/points"
	switch mode {
	case vectorDelete:
		return vectorRequest(fmt.Sprintf("POST %s/delete?wait=true", path), requestBody{{"points", []int{1}}})
	case vectorUpsert:
		point := requestBody{{"id", 1}, {"vector", c.sample(nil)}, {"payload", requestBody{{"title", "updated vector"}, {"kind", "demo"}}}}
		return vectorRequest(fmt.Sprintf("PUT %s?wait=true", path), requestBody{{"points", []requestBody{point}}})
	case vectorSearch:
		return vectorRequest(fmt.Sprintf("POST %s/search", path), requestBody{{"vector", c.vector(search)}, {"limit", top}, {"with_payload", true}, {"with_vector", false}})
	}
	return vectorRequest(fmt.Sprintf("POST %s/scroll", path), requestBody{{"limit", 100}, {"with_payload", true}, {"with_vector", false}})
}

func (c *vectorCollection) milvusRequest(mode vectorMode, search string, top int, fresh bool) string {
	body := requestBody{{"dbName", firstText(c.database, "default")}, {"collectionName", c.id}}
	action := "query"
	switch mode {
	case vectorDelete:
		filter := "id in [1]"
		if i := slices.IndexFunc(c.fields, func(f vectorField) bool { return f.PrimaryKey }); i >= 0 {
			value, _ := plainJSON(c.usual(&c.fields[i]))
			filter = fmt.Sprintf("%s in [%s]", c.fields[i].Name, value)
		}
		action, body = "delete", append(body, requestMember{"filter", filter})
	case vectorUpsert:
		entity := requestBody{}
		for i := range c.fields {
			f := &c.fields[i]
			if !f.Computed && (!f.AutoID || f.PrimaryKey) && (f.isVector() || !f.Nullable && !f.HasDefault) {
				entity = append(entity, requestMember{f.Name, c.usual(f)})
			}
		}
		action, body = "upsert", append(body, requestMember{"data", []requestBody{entity}})
	case vectorSearch:
		action, body = "search", append(body, requestMember{"data", []any{c.milvusTerm(search)}}, requestMember{"limit", top}, requestMember{"outputFields", []string{"*"}})
		if field := c.searchField(); field != nil {
			body = append(body, requestMember{"annsField", field.Name})
		}
	default:
		body = append(body, requestMember{"filter", ""}, requestMember{"limit", 100}, requestMember{"outputFields", []string{"*"}})
		if fresh {
			body = append(body, requestMember{"consistencyLevel", "Strong"})
		}
	}
	return vectorRequest(fmt.Sprintf("POST /v2/vectordb/entities/%s", action), body)
}

// milvusTerm is what Milvus searches for: a vector, or the text a function makes one of.
func (c *vectorCollection) milvusTerm(typed string) any {
	field := c.searchField()
	var value any
	valid := json.Unmarshal([]byte(typed), &value) == nil
	if field != nil && field.Computed {
		if text, ok := value.(string); valid && ok {
			return text
		}
		return firstText(strings.TrimSpace(typed), "x")
	}
	switch value.(type) {
	case []any, map[string]any:
		return json.RawMessage(typed)
	}
	if field == nil {
		return []any{}
	}
	return c.usual(field)
}

func (c *vectorCollection) weaviateRequest(mode vectorMode, search string, top int) string {
	class := firstText(c.id, "Collection")
	switch mode {
	case vectorDelete:
		return "DELETE /v1/objects/{id}"
	case vectorUpsert:
		return vectorRequest("POST /v1/objects", requestBody{{"class", class}, {"properties", requestBody{{"title", "updated vector"}, {"kind", "demo"}}}})
	case vectorSearch:
		vector, _ := plainJSON(c.vector(search))
		query := "{ Get { " + class + "(limit: " + strconv.Itoa(top) + ", nearVector: {vector: " + string(vector) + "}) { _additional { distance id } } } }"
		return vectorRequest("POST /v1/graphql", requestBody{{"query", query}})
	}
	return fmt.Sprintf("GET /v1/objects?class=%s&limit=100", encodeURLPart(class))
}

func (c *vectorCollection) chromaRequest(mode vectorMode, search string, top int) string {
	path := "/api/v2/tenants/" + encodeURLPart(firstText(strings.TrimSpace(c.tenant), "default_tenant")) +
		"/databases/" + encodeURLPart(firstText(strings.TrimSpace(c.database), "default_database")) + "/collections/" + encodeURLPart(firstText(c.id, "collection-id"))
	switch mode {
	case vectorDelete:
		return vectorRequest(fmt.Sprintf("POST %s/delete", path), requestBody{{"ids", []string{"id1"}}})
	case vectorUpsert:
		return vectorRequest(fmt.Sprintf("POST %s/upsert", path), requestBody{
			{"ids", []string{"id1"}}, {"embeddings", []any{c.sample(nil)}}, {"documents", []string{"sample document"}}, {"metadatas", []requestBody{{}}},
		})
	case vectorSearch:
		return vectorRequest(fmt.Sprintf("POST %s/query", path), requestBody{
			{"query_embeddings", []any{c.vector(search)}}, {"n_results", top}, {"include", []string{"documents", "metadatas", "distances"}},
		})
	}
	return vectorRequest(fmt.Sprintf("POST %s/get", path), requestBody{{"limit", 100}, {"include", []string{"documents", "metadatas"}}})
}
