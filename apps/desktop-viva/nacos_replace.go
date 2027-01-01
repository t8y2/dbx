package main

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

// replaceItem is a configuration in which something is replaced: first what is planned,
// then what came of it.
type replaceItem struct {
	nacosConfigKey
	Before      string `json:"beforeContent"`
	After       string `json:"afterContent"`
	Count       int    `json:"replacements"`
	MD5         string `json:"expectedMd5,omitempty"`
	Format      string `json:"configType,omitempty"`
	Application string `json:"appName,omitempty"`
	Description string `json:"desc,omitempty"`
	Tags        string `json:"tags,omitempty"`

	Status  string `json:"status,omitempty"`     // what came of it, or "" before
	Applied string `json:"appliedMd5,omitempty"` // of what was published
	Undone  string `json:"undone,omitempty"`     // what came of taking it back
	Message string `json:"message,omitempty"`    // about the last of the two
	// Uncertain is set before a write and taken back when its result is known. It stays when
	// the client ended in between, and then nothing is done to the configuration any more.
	Uncertain bool `json:"uncertain,omitempty"`
}

const (
	itemReplaced = "replaced"
	itemRestored = "restored"
	itemConflict = "conflict"
	itemFailed   = "failed"
)

// undoes reports whether the item can be taken back.
func (i *replaceItem) undoes() bool {
	return i.Status == itemReplaced && i.Undone != itemRestored && !i.Uncertain
}

// The states of a batch. One that was interrupted stays in one of the two that go on.
const (
	batchApplying = "applying"
	batchApplied  = "completed"
	batchUndoing  = "rollingBack"
	batchUndone   = "rollbackCompleted"
)

// replaceBatch is a replacement in many configurations as the history keeps it.
type replaceBatch struct {
	ID          string        `json:"id"`
	Target      string        `json:"target"` // which server it was
	Created     time.Time     `json:"createdAt"`
	Scope       string        `json:"scope"`
	Namespace   string        `json:"namespace"`
	Group       string        `json:"group"`
	DataID      string        `json:"dataId"`
	State       string        `json:"state"`
	Search      string        `json:"search"`
	Replacement string        `json:"replacement"`
	Items       []replaceItem `json:"items"`
}

func (b *replaceBatch) count(status string, of func(*replaceItem) string) (count int) {
	for i := range b.Items {
		if of(&b.Items[i]) == status {
			count++
		}
	}
	return count
}

// report says how many were replaced, and undone how many were taken back.
func (b *replaceBatch) report() string {
	of := func(i *replaceItem) string { return i.Status }
	return trf("%d replaced, %d conflicts, %d failed", b.count(itemReplaced, of), b.count(itemConflict, of), b.count(itemFailed, of))
}

func (b *replaceBatch) undone() string {
	if b.State != batchUndoing && b.State != batchUndone {
		return ""
	}
	of := func(i *replaceItem) string { return i.Undone }
	return trf("Rollback: %d restored, %d conflicts, %d failed", b.count(itemRestored, of), b.count(itemConflict, of), b.count(itemFailed, of))
}

func (b *replaceBatch) undoes() bool {
	return slices.ContainsFunc(b.Items, func(i replaceItem) bool { return i.undoes() })
}

func (b *replaceBatch) uncertain() bool {
	return b.State != batchApplying && slices.ContainsFunc(b.Items, func(i replaceItem) bool { return i.Uncertain })
}

// replaceServer is what a replacement needs: the configurations of a server, and a place
// where the batch survives the end of the client.
type replaceServer struct {
	get     func(nacosConfigKey) (nacosConfig, error)
	publish func(config nacosConfig, cas string) error
	keep    func(*replaceBatch) error
}

func (w *workspace) replaceServer(connectionID string) replaceServer {
	core := w.core
	return replaceServer{
		get: func(key nacosConfigKey) (nacosConfig, error) {
			return callNacos[nacosConfig](core, "config", connectionID, key)
		},
		publish: func(config nacosConfig, cas string) error {
			_, err := callNacos[done](core, "publish", connectionID, struct {
				nacosConfig
				CAS string `json:"casMd5,omitempty"`
			}{config, cas})
			return err
		},
		keep: func(batch *replaceBatch) error {
			if _, err := callNacos[done](core, "keepReplace", connectionID, batch); err != nil {
				return errNotKept
			}
			return nil
		},
	}
}

var errNotKept = errors.New("the batch could not be kept")

// refusedByCAS finds the error of a server that had another version than was expected.
var refusedByCAS = regexp.MustCompile(`(?i)\bcas\b|casmd5`)

// write publishes other content for an item, unless it is not what it was expected to be,
// and looks whether the server has it.
func (s *replaceServer) write(i *replaceItem, before, md5, after, good, changed, unverified string) (status, message, now string) {
	current, err := s.get(i.nacosConfigKey)
	if err != nil {
		return itemFailed, err.Error(), ""
	}
	if current.Content != before || md5 != "" && current.MD5 != "" && md5 != current.MD5 {
		return itemConflict, tr(changed), ""
	}
	config := nacosConfig{nacosConfigKey: i.nacosConfigKey, Application: i.Application, Description: i.Description, Tags: i.Tags, Format: i.Format, Content: after}
	if err := s.publish(config, current.MD5); err != nil {
		if refusedByCAS.MatchString(err.Error()) {
			return itemConflict, err.Error(), ""
		}
		return itemFailed, err.Error(), ""
	}
	if current, err = s.get(i.nacosConfigKey); err != nil {
		return itemFailed, err.Error(), ""
	}
	if current.Content != after {
		return itemFailed, tr(unverified), ""
	}
	return good, "", current.MD5
}

// each does something to some of the items, and keeps the batch before and after each, so
// that it is always known what was done. It stops when that fails.
func (s *replaceServer) each(batch *replaceBatch, which func(*replaceItem) bool, do func(*replaceItem)) error {
	for at := range batch.Items {
		i := &batch.Items[at]
		if !which(i) {
			continue
		}
		i.Uncertain = true
		if err := s.keep(batch); err != nil {
			i.Uncertain = false // nothing was written yet
			return err
		}
		do(i)
		i.Uncertain = false
		if err := s.keep(batch); err != nil {
			return err
		}
	}
	return nil
}

func (s *replaceServer) apply(batch *replaceBatch) error {
	batch.State = batchApplying
	if err := s.keep(batch); err != nil {
		return err
	}
	err := s.each(batch, func(*replaceItem) bool { return true }, func(i *replaceItem) {
		i.Status, i.Message, i.Applied = s.write(i, i.Before, i.MD5, i.After, itemReplaced, "Configuration changed after preview", "Published content verification failed")
	})
	if err != nil {
		return err
	}
	batch.State = batchApplied
	return s.keep(batch)
}

func (s *replaceServer) undo(batch *replaceBatch) error {
	batch.State = batchUndoing
	if err := s.keep(batch); err != nil {
		return err
	}
	err := s.each(batch, (*replaceItem).undoes, func(i *replaceItem) {
		i.Undone, i.Message, _ = s.write(i, i.After, i.Applied, i.Before, itemRestored, "Configuration changed after replacement", "Rollback verification failed")
	})
	if err != nil {
		return err
	}
	if !batch.uncertain() {
		batch.State = batchUndone
	}
	return s.keep(batch)
}

// readAll reads configurations, some at a time.
func (s *replaceServer) readAll(matches []nacosMatch) ([]nacosConfig, error) {
	configs, failures := make([]nacosConfig, len(matches)), make([]error, len(matches))
	places := make(chan struct{}, 8)
	var all sync.WaitGroup
	for i, match := range matches {
		places <- struct{}{}
		all.Go(func() {
			defer func() { <-places }()
			configs[i], failures[i] = s.get(match.key())
			// What a server does not repeat is known from the match.
			config := &configs[i]
			config.Namespace, config.Group, config.DataID = cmp.Or(config.Namespace, match.Namespace), cmp.Or(config.Group, match.Group), cmp.Or(config.DataID, match.DataID)
		})
	}
	all.Wait()
	return configs, errors.Join(failures...)
}

// replaceTarget tells servers apart, so that a batch is not taken back on another one that
// the connection goes to by now. It has no secrets.
func (w *workspace) replaceTarget(connectionID string) string {
	c := w.connection(connectionID)
	if c == nil {
		return ""
	}
	look := c.nacosLook()
	text, _ := json.Marshal([]any{c.Host, c.Port, look.Address, cmp.Or(look.Context, "/nacos"), cmp.Or(look.Implementation, "nacos"), look.RNacosConsole})
	return string(text)
}

const (
	replaceFailed   = "Could not save or read batch history. Further publishing has stopped. Check local storage space and review history before retrying; uncertain items may require checking Nacos config history."
	replaceMismatch = "This connection now points to a different Nacos server, or no longer exists. Preview again; historical rollback is blocked to protect the other server."
	replaceBusy     = "Another tab is executing an operation on this connection. Retry after it finishes."
)

// preview looks for the configurations to change and plans how.
func (r *nacosReplace) preview() {
	p, w := r.page, r.page.workspace
	r.forget()
	r.runs++
	run := r.runs
	ctx, stop := context.WithCancel(context.Background())
	r.previewing, r.scanned, r.matched, r.target = stop, 0, 0, w.replaceTarget(p.at.ConnectionID)
	request := nacosScanRequest{Namespace: p.at.Database, Scope: r.scope, Query: r.search, Group: strings.TrimSpace(r.group), DataID: strings.TrimSpace(r.dataID)}
	batch := &replaceBatch{
		ID: randomID(), Target: r.target, Scope: r.scope, Namespace: publicNamespace(p.at.Database), Group: request.Group, DataID: request.DataID, Search: r.search, Replacement: r.replacement,
	}
	end := func(failure string) {
		stop()
		r.previewing, r.failure = nil, failure
	}
	w.scanNacos(ctx, p.at.ConnectionID, request, func(news *nacosScan) {
		if r.runs == run {
			r.scanned = news.Scanned
			r.matched += len(news.Matches)
		}
	}, func(result *nacosScan, failure string) {
		switch {
		case r.runs != run:
			return
		case failure != "" || result == nil:
			end(failure)
			return
		case result.incomplete():
			end(tr("The global search result is incomplete, so no replacement plan was created. Narrow the filters or retry."))
			return
		}
		server := w.replaceServer(p.at.ConnectionID)
		w.background.run(func() func() {
			configs, err := server.readAll(result.Matches)
			var plan struct {
				Items []replaceItem `json:"items"`
			}
			if err == nil {
				err = w.core.call("nacos.replacePlan", map[string]any{"configs": configs, "search": batch.Search, "replacement": batch.Replacement}, &plan)
			}
			return func() {
				if r.runs != run {
					return
				}
				if err != nil {
					end(err.Error())
					return
				}
				end("")
				batch.Items = plan.Items
				r.batch, r.picked = batch, map[nacosConfigKey]bool{}
				for i := range plan.Items {
					r.picked[plan.Items[i].identity()] = true
				}
				r.look(0)
			}
		})
	})
}

func (r *nacosReplace) cancel() {
	if r.previewing != nil {
		r.previewing()
		r.previewing = nil
		r.runs++
	}
}

// guarded is the namespace the gate asks about: one for production, if there is such a one
// among those that change.
func (r *nacosReplace) guarded(items []replaceItem) target {
	at := r.page.at
	c := r.page.workspace.connection(at.ConnectionID)
	for i := range items {
		if c == nil {
			break
		}
		if production, _ := c.production(publicNamespace(items[i].Namespace)); production {
			at.Database = items[i].Namespace
			return at
		}
	}
	return at
}

// work runs a part of a batch that writes. One connection only does one at a time.
func (r *nacosReplace) work(batch *replaceBatch, do func(server *replaceServer, batch *replaceBatch) error) {
	p, w := r.page, r.page.workspace
	id := p.at.ConnectionID
	switch {
	case w.nacos.replacing[id]:
		r.failure = tr(replaceBusy)
		return
	case batch.Target != w.replaceTarget(id):
		r.failure = tr(replaceMismatch)
		return
	}
	if w.nacos.replacing == nil {
		w.nacos.replacing = map[string]bool{}
	}
	w.nacos.replacing[id], r.working, r.failure = true, true, ""
	server := w.replaceServer(id)
	working := *batch
	working.Items = slices.Clone(batch.Items)
	w.background.run(func() func() {
		err := do(&server, &working)
		return func() {
			delete(w.nacos.replacing, id)
			r.working, r.batch, r.sent = false, &working, true
			r.look(min(r.at, max(len(working.Items)-1, 0)))
			if err != nil {
				r.failure = tr(replaceFailed)
			}
			r.readHistory()
			p.changedByReplace()
		}
	})
}

func (r *nacosReplace) apply() {
	batch := *r.batch
	batch.Created = time.Now()
	batch.Items = slices.DeleteFunc(slices.Clone(r.batch.Items), func(i replaceItem) bool { return !r.picked[i.identity()] })
	r.page.workspace.guardNacos(r.guarded(batch.Items), "Global replace", func() {
		r.at = 0
		r.work(&batch, (*replaceServer).apply)
	})
}

func (r *nacosReplace) askUndo() {
	batch := r.batch
	r.page.workspace.askNacosLoss(r.guarded(batch.Items), redisQuestion{
		title: "Roll back this replacement batch", action: "Rollback replaced configs", details: batch.Search + " → " + batch.Replacement,
		message: "Publish the saved original content for confirmed replacements? Configs changed since replacement will be skipped. Already restored configs will not be published again.",
		proceed: func() { r.work(batch, (*replaceServer).undo) },
	})
}

func (r *nacosReplace) askDelete(batch *replaceBatch) {
	p, w := r.page, r.page.workspace
	w.redis.question.ask(redisQuestion{
		title: "Delete batch history", action: "Delete record",
		message: "Delete this local record and its rollback snapshots? Published Nacos configs will not change. You will no longer be able to roll back this batch here.",
		proceed: func() {
			askNacos(w, "dropReplace", p.at.ConnectionID, batch.ID, func(_ done, err error) {
				if err != nil {
					r.failure = tr(replaceFailed)
				}
				r.readHistory()
			})
		},
	})
}

func (r *nacosReplace) readHistory() {
	p := r.page
	r.reads++
	reads := r.reads
	r.reading = true
	askNacos(p.workspace, "replaceHistory", p.at.ConnectionID, nil, func(batches []*replaceBatch, err error) {
		if r.reads != reads {
			return
		}
		if r.reading = false; err != nil {
			r.failure = tr(replaceFailed)
			return
		}
		r.batches = batches
	})
}

// changedByReplace reads again what a replacement can have changed.
func (p *nacosConsole) changedByReplace() {
	for _, tab := range p.workspace.tabs {
		other, ok := tab.(*nacosConsole)
		if !ok || !other.asked || other.at.ConnectionID != p.at.ConnectionID {
			continue
		}
		other.configs.load(other.configs.page)
		if e := &other.editor; e.shown && !e.creating && !e.changed() {
			e.open(e.before.nacosConfigKey)
		}
	}
}
