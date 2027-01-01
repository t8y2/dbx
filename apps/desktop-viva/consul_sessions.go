package main

import (
	"encoding/json"

	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/ui"
)

type consulServiceCheck struct {
	ID        string `json:"ID"`
	Namespace string `json:"Namespace"`
}

// consulSession is what a program holds locks by.
type consulSession struct {
	ID            string               `json:"ID"`
	Name          string               `json:"Name"`
	Node          string               `json:"Node"`
	LockDelay     time.Duration        `json:"LockDelay"`
	Behavior      string               `json:"Behavior"`
	TTL           string               `json:"TTL"`
	NodeChecks    []string             `json:"NodeChecks"`
	ServiceChecks []consulServiceCheck `json:"ServiceChecks"`
	Namespace     string               `json:"Namespace"`
	Partition     string               `json:"Partition"`
	Created       uint64               `json:"CreateIndex"`
	Modified      uint64               `json:"ModifyIndex"`
}

func (s *consulSession) checks() []string {
	var checks []string
	for _, check := range s.NodeChecks {
		checks = append(checks, tr("Node")+": "+check)
	}
	for _, check := range s.ServiceChecks {
		text := tr("Service") + ": " + check.ID
		if check.Namespace != "" {
			text += " @ " + check.Namespace
		}
		checks = append(checks, text)
	}
	return checks
}

type consulHeld struct {
	Items []struct {
		Key   string `json:"key"`
		Locks string `json:"lockIndex"`
	} `json:"items"`
	Complete bool `json:"complete"`
}

const (
	consulReleases = "release"
	consulDeletes  = "delete"
	consulEnds     = "ttl"
	consulStays    = "persistent"
)

// consulSessions are the sessions of the cluster and the locks that are held by them
// (ConsulSessions.vue).
type consulSessions struct {
	page     *consulPage
	asked    bool
	round    int // tells the reply of the last load from those it replaced
	loading  bool
	sessions []consulSession
	filtered bool // there are some the user may not see
	problem  string

	find     ui.Field
	ends     string // whether those with an end show, or without
	behavior string // of those that show
	at       int

	open    string // the session that shows more
	held    map[string]consulHeld
	reading string // the session whose keys are read
	busy    bool

	form consulSessionForm
	lock consulLock

	renewing string // the session that is kept
	renewal  *time.Timer
}

func (s *consulSessions) workspace() *workspace { return s.page.workspace }
func (s *consulSessions) id() string            { return s.page.at.ConnectionID }

func (s *consulSessions) byID(id string) *consulSession {
	if at := slices.IndexFunc(s.sessions, func(one consulSession) bool { return one.ID == id }); at >= 0 {
		return &s.sessions[at]
	}
	return nil
}

func (s *consulSessions) load() {
	s.asked = true
	s.round++
	round := s.round
	s.loading, s.problem = true, ""
	askConsul(s.workspace(), "sessions", s.id(), struct{}{}, func(list consulList[[]consulSession], err error) {
		if s.round != round {
			return
		}
		if s.loading = false; err != nil {
			s.problem = err.Error()
			return
		}
		s.sessions, s.filtered = list.Items, list.Meta.Filtered
		if s.renewing != "" && s.byID(s.renewing) == nil {
			s.letGo()
		}
		if s.byID(s.lock.session) == nil {
			s.lock.session = ""
			if len(s.sessions) > 0 {
				s.lock.session = s.sessions[0].ID
			}
		}
	})
}

func (s *consulSessions) found() []consulSession {
	query := strings.ToLower(strings.TrimSpace(s.find.Text()))
	return slices.DeleteFunc(slices.Clone(s.sessions), func(one consulSession) bool {
		if s.ends != consulAny && (s.ends == consulEnds) != (one.TTL != "") || s.behavior != consulAny && one.Behavior != s.behavior {
			return true
		}
		text := strings.Join(append(one.checks(), one.Name, one.ID, one.Node, one.TTL, one.Behavior), "\n")
		return !strings.Contains(strings.ToLower(text), query)
	})
}

func (s *consulSessions) narrowed() bool {
	return strings.TrimSpace(s.find.Text()) != "" || s.ends != consulAny || s.behavior != consulAny
}

// change runs a method that changes a session or a lock, and then what is to follow.
func change[T any](s *consulSessions, method string, body any, then func(T)) {
	s.busy, s.problem = true, ""
	askConsul(s.workspace(), method, s.id(), body, func(reply T, err error) {
		if s.busy = false; err != nil {
			s.problem = err.Error()
			return
		}
		then(reply)
	})
}

// consulDuration matches what Consul takes for a time; Go would take more.
var consulDuration = regexp.MustCompile(`^(\d+(\.\d+)?(ms|s|m|h))+$`)

// consulSeconds reads a time, which must be between two others.
func consulSeconds(text string, least, most time.Duration) bool {
	d, err := time.ParseDuration(text)
	return consulDuration.MatchString(text) && err == nil && d >= least && d <= most
}

type consulSessionForm struct {
	open                      bool
	name, node, ttl, delay    string
	behavior                  string
	nodeChecks, serviceChecks string
}

func newConsulSessionForm() consulSessionForm {
	return consulSessionForm{ttl: "30s", delay: "15s", behavior: consulReleases, nodeChecks: "serfHealth"}
}

// problem is why no session can be made of the form, or "".
func (f *consulSessionForm) problem() string {
	if ttl := strings.TrimSpace(f.ttl); ttl != "" && !consulSeconds(ttl, 10*time.Second, 24*time.Hour) {
		return tr("TTL must be empty or a valid duration from 10s to 24h.")
	}
	if delay := strings.TrimSpace(f.delay); delay != "" && !consulSeconds(delay, 0, time.Minute) {
		return tr("Lock delay must be a valid duration from 0s to 60s.")
	}
	return ""
}

func (f *consulSessionForm) request() map[string]any {
	given := func(text string) any {
		if text = strings.TrimSpace(text); text != "" {
			return text
		}
		return nil
	}
	services := []consulServiceCheck{}
	for _, check := range splitNames(f.serviceChecks) {
		id, namespace, _ := strings.Cut(check, "@")
		services = append(services, consulServiceCheck{strings.TrimSpace(id), strings.TrimSpace(namespace)})
	}
	return map[string]any{
		"name": f.name, "node": f.node, "ttl": given(f.ttl), "lockDelay": given(f.delay), "behavior": f.behavior,
		"nodeChecks": splitNames(f.nodeChecks), "serviceChecks": services,
	}
}

// splitNames are the names in a text with commas between them.
func splitNames(text string) []string {
	names := []string{}
	for name := range strings.SplitSeq(text, ",") {
		if name = strings.TrimSpace(name); name != "" {
			names = append(names, name)
		}
	}
	return names
}

func (s *consulSessions) create() {
	f := &s.form
	if s.problem = f.problem(); s.problem != "" || s.busy {
		return
	}
	request := f.request()
	make := func() {
		change(s, "createSession", request, func(made consulSession) {
			s.form = newConsulSessionForm()
			s.open = made.ID
			s.load()
		})
	}
	if f.behavior == consulDeletes {
		s.workspace().askConsulLoss(s.id(), redisQuestion{
			title: "Create Session", action: "Create",
			message: tr("Behavior=delete removes every key held by this Session when it is invalidated. Continue?"), proceed: make,
		})
		return
	}
	s.workspace().guardConsul(s.id(), tr("Create Session")+": "+f.name, make)
}

// renew keeps a session for as long again, and with keeps on and on while the page shows.
func (s *consulSessions) renew(id string, keeps bool) {
	s.letGo()
	s.workspace().guardConsul(s.id(), tr("Renew now")+": "+id, func() {
		if keeps {
			s.renewing = id
		}
		s.extend(id)
	})
}

func (s *consulSessions) extend(id string) {
	askConsul(s.workspace(), "renewSession", s.id(), id, func(renewed consulSession, err error) {
		if err != nil {
			s.problem = err.Error()
			s.letGo()
			return
		}
		one := s.byID(id)
		if one == nil {
			s.letGo()
			return
		}
		*one = renewed
		if s.renewing == id {
			s.renewal = time.AfterFunc(renewConsulIn(renewed.TTL), func() {
				s.workspace().background.post(func() { s.again(id) })
			})
		}
	})
}

// again renews a session once more, unless the user has left it.
func (s *consulSessions) again(id string) {
	if s.renewing != id {
		return
	}
	if !s.shows() || s.page.readOnly() || s.workspace().connection(s.id()) == nil {
		s.letGo()
		return
	}
	s.extend(id)
}

func (s *consulSessions) shows() bool {
	return s.page.side == consulSessionsSide && slices.ContainsFunc(s.workspace().groups, func(group *editorGroup) bool { return group.active == tabPage(s.page) })
}

func (s *consulSessions) letGo() {
	if s.renewal != nil {
		s.renewal.Stop()
	}
	s.renewal, s.renewing = nil, ""
}

// renewConsulIn is when a session that lasts so long is renewed: in time, but not all the
// time (sessionRenew.ts).
func renewConsulIn(ttl string) time.Duration {
	lasts, err := time.ParseDuration(ttl)
	if err != nil {
		lasts = 20 * time.Second
	}
	return min(max(lasts/2, time.Second), 30*time.Second)
}

func (s *consulSessions) showKeys(id string) {
	if _, read := s.held[id]; read && s.open == id {
		s.open = ""
		return
	}
	s.open = id
	s.readKeys(id)
}

func (s *consulSessions) readKeys(id string) {
	s.reading = id
	askConsul(s.workspace(), "sessionKeys", s.id(), id, func(held consulHeld, err error) {
		if s.reading == id {
			s.reading = ""
		}
		if err != nil {
			s.problem = err.Error()
			return
		}
		if s.held == nil {
			s.held = map[string]consulHeld{}
		}
		s.held[id] = held
	})
}

// consulLoss is what goes with a session: it deletes its keys, or gives them free.
type consulLoss struct {
	Session  consulSession   `json:"session"`
	Keys     json.RawMessage `json:"heldKeys"`
	Complete bool            `json:"complete"`
}

func (l *consulLoss) names() []string {
	var keys []struct {
		Key string `json:"key"`
	}
	_ = json.Unmarshal(l.Keys, &keys) // the server's own list
	names := make([]string, len(keys))
	for i, key := range keys {
		names[i] = key.Key
	}
	return names
}

// destroy ends a session, once the user has seen what goes with it.
func (s *consulSessions) destroy(id string) {
	change(s, "sessionImpact", id, func(loss consulLoss) {
		if !loss.Complete {
			s.problem = tr("Session impact is incomplete or ACL-filtered. Destruction is blocked.")
			return
		}
		keys := loss.names()
		s.workspace().askConsulLoss(s.id(), redisQuestion{
			title: "Destroy", action: "Destroy",
			message: trf("Destroy Session %s? Behavior: %s. Held keys (%s): %s", id, consulBehavior(loss.Session.Behavior), strconv.Itoa(len(keys)), firstText(strings.Join(keys, ", "), tr("No held keys"))),
			proceed: func() {
				request := map[string]any{"id": id, "expectedBehavior": loss.Session.Behavior, "expectedHeldKeys": loss.Keys}
				change(s, "destroySession", request, func(json.RawMessage) {
					if s.renewing == id {
						s.letGo()
					}
					delete(s.held, id)
					s.load()
				})
			},
		})
	})
}

// consulBehavior is what becomes of the keys of a session, in words.
func consulBehavior(behavior string) string {
	switch behavior {
	case consulDeletes:
		return tr("delete")
	case consulReleases:
		return tr("release")
	}
	return firstText(behavior, tr("Unknown"))
}

// consulLock takes a key for a session, or gives it free.
type consulLock struct {
	open                bool
	key, session, value string
	seen                *keyReply // the key, once it was looked at
}

func (l *consulLock) owner() string {
	if l.seen == nil || l.seen.Facts == nil || l.seen.Facts.Session == nil {
		return ""
	}
	return *l.seen.Facts.Session
}

// inspect looks at the key that is to be locked, and then goes on.
func (s *consulSessions) inspect(then func()) {
	l := &s.lock
	key := strings.TrimSpace(l.key)
	if key == "" || s.busy {
		return
	}
	s.busy, s.problem = true, ""
	w, id := s.workspace(), s.id()
	w.background.run(func() func() {
		var seen keyReply
		err := w.core.keys("get", id, map[string]any{"key": key}, &seen)
		return func() {
			if s.busy = false; err != nil {
				s.problem = err.Error()
				return
			}
			if l.seen = &seen; then != nil {
				then()
			}
		}
	})
}

// take takes the key, or with free gives it back.
func (s *consulSessions) take(free bool) {
	l := &s.lock
	about := "Acquire"
	if free {
		about = "Release"
	}
	s.workspace().guardConsul(s.id(), tr(about)+": "+l.key, func() {
		s.inspect(func() {
			if s.problem = l.why(free); s.problem != "" {
				return
			}
			key := strings.TrimSpace(l.key)
			done := func(json.RawMessage) {
				s.held = nil
				if !free {
					s.open = l.session
				}
				if s.open != "" {
					s.readKeys(s.open)
				}
				s.load()
				s.inspect(nil)
			}
			if free {
				change(s, "unlock", []string{key, l.session}, done)
				return
			}
			modified := "0"
			if l.seen.Facts != nil && l.seen.Facts.Modified != nil {
				modified = *l.seen.Facts.Modified
			}
			change(s, "lock", map[string]any{"key": key, "session": l.session, "value": utf8Value(l.value), "flags": nil, "expectedModifyIndex": modified}, done)
		})
	})
}

// why is the reason that the key can be neither taken nor given back, or "".
func (l *consulLock) why(free bool) string {
	owner := l.owner()
	switch {
	case owner != "" && owner != l.session:
		return trf("Held by Session %s", owner)
	case !free || owner != "":
		return ""
	case !l.seen.Found:
		return tr("Key does not exist")
	}
	return tr("Key is not currently held")
}
