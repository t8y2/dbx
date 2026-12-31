package main

import (
	"encoding/base64"
	"fmt"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// redisArgument writes bytes as redis-cli reads them: in quotes when they are not plain,
// with escapes where they are not text.
func redisArgument(data []byte) string {
	plain := len(data) > 0
	for _, c := range data {
		if c >= utf8.RuneSelf || !unicode.IsLetter(rune(c)) && !unicode.IsDigit(rune(c)) && !strings.ContainsRune("_-:./@+~%", rune(c)) {
			plain = false
			break
		}
	}
	if plain {
		return string(data)
	}
	var out strings.Builder
	out.WriteByte('"')
	for len(data) > 0 {
		r, size := utf8.DecodeRune(data)
		switch {
		case r == '"' || r == '\\':
			out.WriteString(`\` + string(r))
		case r == '\n':
			out.WriteString(`\n`)
		case r == '\r':
			out.WriteString(`\r`)
		case r == '\t':
			out.WriteString(`\t`)
		case r == utf8.RuneError && size == 1 || !unicode.IsPrint(r):
			for _, c := range data[:size] {
				fmt.Fprintf(&out, `\x%02x`, c)
			}
		default:
			out.WriteRune(r)
		}
		data = data[size:]
	}
	out.WriteByte('"')
	return out.String()
}

func rawArgument(raw string) string {
	data, err := base64.StdEncoding.DecodeString(raw)
	if err != nil {
		return redisArgument([]byte(raw))
	}
	return redisArgument(data)
}

// redisSlot is the part of a cluster a key is in. Only what is in braces counts, when the
// name has that.
func redisSlot(key []byte) int {
	if start := slices.Index(key, '{'); start >= 0 {
		if size := slices.Index(key[start+1:], '}'); size > 0 {
			key = key[start+1 : start+1+size]
		}
	}
	crc := uint16(0)
	for _, c := range key {
		crc ^= uint16(c) << 8
		for range 8 {
			if crc&0x8000 != 0 {
				crc = crc<<1 ^ 0x1021
			} else {
				crc <<= 1
			}
		}
	}
	return int(crc % 16384)
}

// deleteCommands are the commands that delete keys, as the core sends them.
func deleteCommands(db int, cluster bool, raws []string) string {
	var lines []string
	if db > 0 && !cluster {
		lines = append(lines, fmt.Sprintf("SELECT %d", db))
	}
	groups := [][]string{raws}
	if cluster { // one command can only name keys of one slot
		places := map[int]int{}
		groups = nil
		for _, raw := range raws {
			data, _ := base64.StdEncoding.DecodeString(raw)
			slot := redisSlot(data)
			if _, ok := places[slot]; !ok {
				places[slot] = len(groups)
				groups = append(groups, nil)
			}
			groups[places[slot]] = append(groups[places[slot]], raw)
		}
	}
	for _, group := range groups {
		for batch := range slices.Chunk(group, keyMutationBatch) {
			names := make([]string, len(batch))
			for i, raw := range batch {
				names[i] = rawArgument(raw)
			}
			lines = append(lines, "DEL "+strings.Join(names, " "))
		}
	}
	return strings.Join(lines, "\n")
}

func (l *keyList) cluster() bool { return l.page.look().Mode == clusterRedis }

// askDelete asks before keys are deleted. found says that they are what a search found and
// not all there are.
func (l *keyList) askDelete(name string, raws []string, found bool) {
	if len(raws) == 0 || l.busy() {
		return
	}
	what := "%s\n%d keys"
	if found {
		what = "%s\n%d loaded matching keys"
	}
	l.page.workspace.askRedis(l.page.at, fromRedisKeys, redisQuestion{
		message: redisDeleteMessage, details: trf(what, name, len(raws)), action: "Confirm Delete",
		commands: deleteCommands(redisPlaceOf(l.page.at).DB, l.cluster(), raws),
		proceed:  func() { l.deleteKeys(raws) },
	})
}

// deleteKeys deletes keys, some at a time. After a failure the list is read again: some
// can be gone.
func (l *keyList) deleteKeys(raws []string) {
	w, place := l.page.workspace, redisPlaceOf(l.page.at)
	l.abandon()
	l.changing = true
	w.background.run(func() func() {
		deleted, err := 0, error(nil)
		for start := 0; start < len(raws) && err == nil; start += keyMutationBatch {
			count := 0
			err = w.core.call("redis.delete", redisKeys{place, raws[start:min(start+keyMutationBatch, len(raws))]}, &count)
			deleted += count
		}
		return func() {
			l.changing = false
			l.page.countChanged(-deleted)
			if err != nil {
				w.report(err)
				l.load()
				return
			}
			gone := map[string]bool{}
			for _, raw := range raws {
				gone[raw] = true
			}
			l.remove(func(key *redisKey) bool { return gone[key.Raw] })
		}
	})
}

// askDeleteFolder asks before everything whose name starts as the folder is deleted, also
// what is not listed yet.
func (l *keyList) askDeleteFolder(n *keyNode) {
	if l.busy() || !l.wholeFolders() {
		return
	}
	place := redisPlaceOf(l.page.at)
	pattern := subtreePattern(n.path, l.tree.separator)
	var lines []string
	if place.DB > 0 && !l.cluster() {
		lines = append(lines, fmt.Sprintf("SELECT %d", place.DB))
	}
	lines = append(lines, "SCAN 0 MATCH "+redisArgument([]byte(pattern))+" COUNT 500", "DEL <every key that is found>")
	if l.cluster() {
		lines = append([]string{"# on every master"}, lines...)
	}
	l.page.workspace.askRedis(l.page.at, fromRedisKeys, redisQuestion{
		message: redisDeleteMessage, action: "Confirm Delete", commands: strings.Join(lines, "\n"),
		details: trf("%s\nAll keys under this group will be deleted (%d loaded)", strings.Join(n.path, l.tree.separator), n.count),
		proceed: func() { l.deleteMatching(pattern) },
	})
}

func (l *keyList) deleteMatching(pattern string) {
	w := l.page.workspace
	request := map[string]any{"connectionId": l.page.at.ConnectionID, "db": redisPlaceOf(l.page.at).DB, "pattern": pattern}
	l.abandon()
	l.changing = true
	w.background.run(func() func() {
		deleted := 0
		err := w.core.call("redis.deleteMatching", request, &deleted)
		return func() {
			l.changing = false
			if err != nil {
				w.report(err)
				l.load()
				w.refreshRedisCounts(l.page.at.ConnectionID)
				return
			}
			l.page.countChanged(-deleted)
			matcher := compileKeyPattern(pattern)
			l.clearChosen()
			l.remove(func(key *redisKey) bool { return matcher.matches(key.name()) })
			l.page.details.close(func(tab redisDetail) bool {
				return matcher.matches((&redisKey{Raw: tab.Raw, Display: tab.Display}).name())
			})
			w.toast(trf("Deleted %d keys", deleted))
		}
	})
}
