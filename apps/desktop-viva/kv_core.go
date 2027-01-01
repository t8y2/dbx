package main

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"unicode/utf8"
)

// keyValue is bytes of Consul, etcd or ZooKeeper, as text when they are that.
type keyValue struct {
	Encoding string `json:"encoding"` // utf8 or base64
	Data     string `json:"data"`
}

func utf8Value(text string) *keyValue { return &keyValue{"utf8", text} }

func (v *keyValue) binary() bool { return v != nil && v.Encoding == "base64" }

// readable is the text of a value. Bytes that are not text show as �.
func (v *keyValue) readable() (text string, lossy bool, ok bool) {
	if v == nil {
		return "", false, true
	}
	if !v.binary() {
		return v.Data, false, true
	}
	data, err := base64.StdEncoding.DecodeString(strings.Join(strings.Fields(v.Data), ""))
	if err != nil {
		return "", false, false
	}
	return strings.ToValidUTF8(string(data), "�"), !utf8.Valid(data), true
}

// keyFacts is what the server has about a key beside its value. The numbers of etcd have 64
// bits and come as text.
type keyFacts struct {
	Created     *string `json:"createRevision"`
	Modified    *string `json:"modRevision"`
	Version     *string `json:"version"`
	Lease       *string `json:"lease"`
	TTL         *int64  `json:"ttl"`
	Size        *uint64 `json:"valueSize"`
	CZxid       *int64  `json:"czxid"`
	MZxid       *int64  `json:"mzxid"`
	PZxid       *int64  `json:"pzxid"`
	CTime       *int64  `json:"ctime"`
	MTime       *int64  `json:"mtime"`
	CVersion    *int64  `json:"cversion"`
	AVersion    *int64  `json:"aversion"`
	Owner       *int64  `json:"ephemeralOwner"`
	Length      *uint64 `json:"dataLength"`
	ChildrenNum *int64  `json:"numChildren"`
	Flags       *string `json:"flags"`
	Locks       *string `json:"lockIndex"`
	Session     *string `json:"session"` // that holds the key of Consul
}

// lease is the lease the key is bound to, or "".
func (f *keyFacts) lease() string {
	if f == nil || f.Lease == nil || *f.Lease == "0" {
		return ""
	}
	return *f.Lease
}

type keySummary struct {
	Key   string    `json:"key"`
	Bytes *keyValue `json:"keyBytes"` // the name when it is not text, or as it is
	Value *keyValue `json:"value"`    // when it was asked for
	keyFacts
}

// identity tells keys apart whose names show the same.
func (k *keySummary) identity() string {
	if k.Bytes.binary() {
		return "base64:" + k.Bytes.Data
	}
	return k.Key
}

type keyListing struct {
	Keys     []keySummary `json:"keys"`
	More     *string      `json:"continuation"`
	Revision *string      `json:"revision"`
	Filtered bool         `json:"filteredByAcls"` // there are keys the user may not see
}

type keyReply struct {
	Found bool      `json:"found"`
	Key   string    `json:"key"`
	Bytes *keyValue `json:"keyBytes"`
	Value *keyValue `json:"value"`
	Facts *keyFacts `json:"metadata"`
}

// summary is the key with what the server has about it.
func (r *keyReply) summary(name string) *keySummary {
	key := &keySummary{Key: name, Bytes: r.Bytes}
	if r.Facts != nil {
		key.keyFacts = *r.Facts
	}
	return key
}

type keyChange struct {
	Lease    string    `json:"lease,omitempty"`
	TTL      int64     `json:"ttl,omitempty"`
	Write    string    `json:"writeMode,omitempty"`
	Mode     string    `json:"createMode,omitempty"`
	Bytes    *keyValue `json:"keyBytes,omitempty"`
	Modified string    `json:"expectedModRevision,omitempty"`
	Created  string    `json:"expectedCreateRevision,omitempty"`
	Flags    string    `json:"flags,omitempty"`
}

type keyEvent struct {
	Type     string    `json:"eventType"` // put or delete
	Revision string    `json:"revision"`
	Value    *keyValue `json:"value"`
	Previous *keyValue `json:"previousValue"`
	Facts    *keyFacts `json:"metadata"`
}

// keys calls a method of kv.rs for a connection.
func (core *coreSession) keys(method, connectionID string, fields map[string]any, result any) error {
	all := map[string]any{"connectionId": connectionID}
	for name, value := range fields {
		all[name] = value
	}
	return core.call("kv."+method, all, result)
}

func (core *coreSession) listKeys(connectionID, prefix, more, revision string, limit int) (listing keyListing, err error) {
	fields := map[string]any{"prefix": prefix, "limit": limit}
	if more != "" {
		fields["continuation"] = more
	}
	if revision != "" {
		fields["revision"] = revision
	}
	return listing, core.keys("list", connectionID, fields, &listing)
}

func (core *coreSession) readKey(connectionID, key string, bytes *keyValue) (reply keyReply, err error) {
	fields := map[string]any{"key": key}
	if bytes != nil {
		fields["keyBytes"] = bytes
	}
	return reply, core.keys("get", connectionID, fields, &reply)
}

// Why a change was refused, as kvMutationError.ts tells it from what the agent says.
const (
	keyTaken     = "A Key with this name already exists. Choose another name, or close this dialog and edit the existing Key."
	keyOutdated  = "This Key changed after it was loaded. Refresh it and try again."
	keyIsMissing = "Key is required"
)

func keyProblem(err error, creating bool) string {
	text, _, _ := strings.Cut(err.Error(), "recent stderr")
	if rest, found := strings.CutPrefix(text, "Agent RPC error"); found {
		if _, said, ok := strings.Cut(rest, ": "); ok {
			text = said
		}
	}
	switch lower := strings.ToLower(text); {
	case strings.Contains(lower, "consul_value_too_large"):
		return tr("Consul KV values cannot exceed 512 KiB.")
	case strings.Contains(lower, "consul_key_locked"):
		return tr("This Key is held by a Consul Session and cannot be edited or deleted.")
	case strings.Contains(lower, "key_already_exists"), creating && strings.Contains(lower, "cas_conflict"):
		return tr(keyTaken)
	case strings.Contains(lower, "cas_conflict"):
		return tr(keyOutdated)
	}
	return strings.TrimSpace(text)
}

// keyBundle is a key in a file, as the web client writes it.
func keyBundle(format, now string, key string, reply *keyReply) []byte {
	name := reply.Bytes
	if name == nil {
		name = utf8Value(key)
	}
	data, _ := json.MarshalIndent(map[string]any{
		"format": format, "version": 1, "exportedAt": now, "prefix": key, "scopeKind": "key",
		"entries": []any{map[string]any{"key": name, "value": reply.Value, "metadata": reply.Facts}},
	}, "", "  ")
	return data
}
