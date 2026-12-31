package main

import (
	"fmt"
	"strconv"
	"strings"
	"unicode/utf8"
)

// Where a write to Redis comes from, as the question about a production database names it.
const (
	fromRedisKeys    = "Redis key browser"
	fromRedisConsole = "Redis console"
)

// guardRedis calls proceed at once, or on a production connection when the user agreed to
// the commands. cancelled is called when the user did not; it may be nil.
func (w *workspace) guardRedis(at target, source, commands string, proceed, cancelled func()) {
	if !w.redisProduction(at) {
		proceed()
		return
	}
	gate := &w.changes.gate
	tab := &queryTab{tabHead: tabHead{workspace: w}, at: at}
	*gate = safetyGate{
		asking: true, tab: tab, at: at, sql: commands, source: source, confirmed: true,
		questions: runQuestions{Production: true}, proceed: proceed, cancelled: cancelled,
	}
	gate.preview.show(dialectFor(""), commands)
	gate.next()
}

func (w *workspace) redisProduction(at target) bool {
	connection := w.connection(at.ConnectionID)
	if connection == nil {
		return false
	}
	production, _ := connection.production(at.Database)
	return production
}

// askRedis asks before a command that takes something away. On a production connection
// the question about that takes its place, so that there is one and not two.
func (w *workspace) askRedis(at target, source string, question redisQuestion) {
	if w.redisProduction(at) {
		w.guardRedis(at, source, question.commands, question.proceed, nil)
		return
	}
	w.redis.question.ask(question)
}

// guard is guardRedis for changes of one key.
func (p *redisPage) guard(raw string, changes []map[string]any, proceed, cancelled func()) {
	commands := ""
	if p.workspace.redisProduction(p.at) { // a value can be large
		commands = p.selecting() + redisChangeCommands(raw, changes)
	}
	p.workspace.guardRedis(p.at, fromRedisKeys, commands, proceed, cancelled)
}

// selecting is the command that selects the database, on a line of its own, where there
// is one to select.
func (p *redisPage) selecting() string {
	if db := redisPlaceOf(p.at).DB; db > 0 && !p.keys.cluster() {
		return "SELECT " + strconv.Itoa(db) + "\n"
	}
	return ""
}

// redisChangeCommands are the commands that make changes of a key, for the user to read. The
// core makes an update of a field or a member in one script, that also checks that nobody
// changed it; what the script does is shown.
func redisChangeCommands(raw string, changes []map[string]any) string {
	key := rawArgument(raw)
	var lines []string
	for _, change := range changes {
		text := func(name string) string {
			value, _ := change[name].(string)
			return redisShownArgument(value)
		}
		say := func(words ...string) { lines = append(lines, strings.Join(words, " ")) }
		switch change["kind"] {
		case "setString":
			say("SET", key, text("value"), "KEEPTTL")
		case "setJson":
			say("JSON.SET", key, "$", text("value"))
		case "rename":
			to, _ := change["to"].(string)
			say("RENAMENX", key, rawArgument(to))
		case "ttl":
			say(redisExpiryCommand(change, "", key))
		case "expireAt":
			say("EXPIREAT", key, fmt.Sprint(change["at"]))
		case "fieldTtl":
			say(redisExpiryCommand(change, "H", key), "FIELDS 1", text("field"))
		case "fieldExpireAt":
			say("HEXPIREAT", key, fmt.Sprint(change["at"]), "FIELDS 1", text("field"))
		case "setField":
			say("HSET", key, text("field"), text("value"))
		case "removeField":
			say("HDEL", key, text("field"))
		case "updateField":
			say("HSET", key, text("field"), text("value"))
			if change["from"] != change["field"] {
				say("HDEL", key, text("from"))
			}
		case "push":
			say("RPUSH", key, text("value"))
		case "setItem":
			say("LSET", key, fmt.Sprint(change["index"]), text("value"))
		case "removeItem":
			const placeholder = `"__DELETED_PLACEHOLDER__"` // the core uses one of its own
			say("LSET", key, fmt.Sprint(change["index"]), placeholder)
			say("LREM", key, "1", placeholder)
		case "addMember":
			say("SADD", key, text("member"))
		case "removeMember":
			say("SREM", key, text("member"))
		case "addScored":
			say("ZADD", key, text("score"), text("member"))
		case "removeScored":
			say("ZREM", key, text("member"))
		case "updateScored":
			say("ZADD", key, text("score"), text("member"))
			if change["from"] != change["member"] {
				say("ZREM", key, text("from"))
			}
		case "addEntry":
			words := []string{"XADD", key, text("id")}
			fields, _ := change["fields"].([][2]string)
			for _, field := range fields {
				words = append(words, redisShownArgument(field[0]), redisShownArgument(field[1]))
			}
			say(words...)
		}
	}
	return strings.Join(lines, "\n")
}

func redisExpiryCommand(change map[string]any, prefix, key string) string {
	if ttl, _ := change["ttl"].(int64); ttl > 0 {
		return fmt.Sprintf("%sEXPIRE %s %d", prefix, key, ttl)
	}
	return prefix + "PERSIST " + key
}

// redisShownArgument is an argument for the user to read. A long one is cut.
func redisShownArgument(text string) string {
	const most = 2000
	if text == "*" { // the server picks the ID of the entry
		return text
	}
	if len(text) <= most {
		return redisArgument([]byte(text))
	}
	end := most
	for !utf8.RuneStart(text[end]) {
		end--
	}
	return redisArgument([]byte(text[:end])) + fmt.Sprintf("… (%s in all)", redisSize(uint64(len(text))))
}
