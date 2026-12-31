package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// redisPlace is a logical database of a connection, for the methods of redis.rs.
type redisPlace struct {
	ConnectionID string `json:"connectionId"`
	DB           int    `json:"db"`
}

func redisPlaceOf(at target) redisPlace {
	db, _ := strconv.Atoi(at.Database) // what is not a number is the first, as for the core
	return redisPlace{at.ConnectionID, max(db, 0)}
}

type redisDatabase struct {
	DB   int     `json:"db"`
	Keys *uint64 `json:"keys"` // nil when the server does not count them
}

func (core *coreSession) redisDatabases(connectionID string) (databases []redisDatabase, err error) {
	return databases, core.call("redis.databases", target{ConnectionID: connectionID}, &databases)
}

func (core *coreSession) flushRedis(at redisPlace) error {
	return core.call("redis.flush", at, new(any))
}

// redisLook is what a connection says about how its keys are shown, from the setting that
// is stored with it.
type redisLook struct {
	Mode      string            `json:"mode"`
	Separator string            `json:"separator"`
	Filter    string            `json:"filter"`
	Templates []string          `json:"templates"`
	PageSize  int               `json:"pageSize"`
	Aliases   map[string]string `json:"aliases"`
	Grouping  *redisGrouping    `json:"grouping"`
}

func (c *connection) redisLook() redisLook {
	look := redisLook{Separator: defaultKeySeparator} // of a connection that was given for this run
	_ = json.Unmarshal([]byte(c.Redis), &look)
	if look.PageSize == 0 {
		look.PageSize = defaultScanPageSize
	}
	return look
}

// saveRedisLook stores some of the settings of a connection and leaves the others.
func (w *workspace) saveRedisLook(connectionID string, fields map[string]any, done func(err error)) {
	fields["id"] = connectionID
	w.background.run(func() func() {
		var saved connection
		err := w.core.call("connections.save", map[string]any{"config": fields}, &saved)
		return func() {
			if err == nil {
				w.putConnection(saved)
				w.sidebar.stale = true
			}
			done(err)
		}
	})
}

// redisBlob is bytes of a server, which need not be text.
type redisBlob struct {
	Raw      string `json:"raw_base64"`
	Encoding string `json:"encoding"`
}

func (b redisBlob) bytes() []byte {
	data, _ := base64.StdEncoding.DecodeString(b.Raw) // the core wrote it
	return data
}

// text is what the bytes are in a file or on the clipboard: text as it is, and escapes for
// all that is not ASCII where they are none.
func (b redisBlob) text() string {
	data := b.bytes()
	if b.Encoding != "binary" && utf8.Valid(data) {
		return string(data)
	}
	var out strings.Builder
	for _, c := range data {
		switch {
		case c == '\\':
			out.WriteString(`\\`)
		case c >= 0x20 && c <= 0x7e:
			out.WriteByte(c)
		default:
			fmt.Fprintf(&out, `\x%02x`, c)
		}
	}
	return out.String()
}

func rawKey(name string) string { return base64.StdEncoding.EncodeToString([]byte(name)) }

type scanRequest struct {
	redisPlace
	Cursor  uint64 `json:"cursor"`
	Pattern string `json:"pattern"`
	Count   int    `json:"count"`
	Calls   int    `json:"maxIterations"`
	Types   bool   `json:"includeTypes"`
}

// scanPage is some keys and where to go on.
type scanPage struct {
	Cursor    uint64
	Total     uint64
	Cancelled bool
	Keys      []*redisKey
}

func (p *scanPage) UnmarshalJSON(data []byte) error {
	var page struct {
		Cursor    uint64 `json:"cursor"`
		Total     uint64 `json:"total_keys"`
		Cancelled bool   `json:"cancelled"`
		Keys      []struct {
			Display string `json:"key_display"`
			Raw     string `json:"key_raw"`
			Type    string `json:"key_type"`
			TTL     *int64 `json:"ttl"`
		} `json:"keys"`
	}
	if err := json.Unmarshal(data, &page); err != nil {
		return err
	}
	now := time.Now()
	*p = scanPage{page.Cursor, page.Total, page.Cancelled, make([]*redisKey, len(page.Keys))}
	for i, key := range page.Keys {
		p.Keys[i] = &redisKey{Display: key.Display, Raw: key.Raw, Type: key.Type, TTL: unknownTTL, seen: now}
		if key.TTL != nil {
			p.Keys[i].TTL = *key.TTL
		}
	}
	return nil
}

func (core *coreSession) scanRedis(request scanRequest) (page scanPage, err error) {
	return page, core.call("redis.scan", request, &page)
}

type valueSearch struct {
	redisPlace
	Cursor  uint64 `json:"cursor"`
	Pattern string `json:"pattern"`
	Query   string `json:"query"`
	Count   int    `json:"count"`
	Names   bool   `json:"includeKeyMatches"`
}

type searchUpdate struct {
	Status  string   `json:"status"`
	Checked int      `json:"checked"`
	Matched int      `json:"matched"`
	Page    scanPage `json:"page"`
	Error   string   `json:"error"`
}

func (core *coreSession) searchRedisValues(search valueSearch) (id string, err error) {
	return id, core.call("redis.search", search, &id)
}

func (core *coreSession) nextOfRedisSearch(id string) (update searchUpdate, err error) {
	return update, core.call("redis.nextOfSearch", connectionRef{id}, &update)
}

// redisKeys names keys of a database by their raw names.
type redisKeys struct {
	redisPlace
	Keys []string `json:"keys"`
}

type redisMetadata struct {
	Raw     string     `json:"key_raw"`
	Type    string     `json:"key_type"`
	TTL     int64      `json:"ttl"`
	Preview *redisBlob `json:"string_preview"`
	seen    time.Time
}

func (core *coreSession) redisMetadata(keys redisKeys) (found []redisMetadata, err error) {
	return found, core.readRedisMetadata(keys, &found)
}

func (core *coreSession) readRedisMetadata(request any, found *[]redisMetadata) error {
	err := core.call("redis.metadata", request, found)
	now := time.Now()
	for i := range *found {
		(*found)[i].seen = now
	}
	return err
}

func nameOfRaw(raw string) string { return string(redisBlob{Raw: raw}.bytes()) }

// displayBytes writes bytes as the core writes the names of keys: text as it is, and
// escapes where it is none.
func displayBytes(data []byte) string {
	if utf8.Valid(data) {
		return string(data)
	}
	var out strings.Builder
	for len(data) > 0 {
		r, size := utf8.DecodeRune(data)
		if r == utf8.RuneError && size == 1 {
			fmt.Fprintf(&out, `\x%02x`, data[0])
		} else {
			out.WriteRune(r)
		}
		data = data[size:]
	}
	return out.String()
}
