package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// session is the open tabs as the next run finds them. What a tab shows is not in it, and
// of its connection only the ID.
type session struct {
	Version int          `json:"version"`
	Tabs    []savedTab   `json:"tabs"`
	Active  int          `json:"activeTabId"` // of savedTab.ID
	Groups  []savedGroup `json:"groups"`
	Stacked bool         `json:"stacked,omitempty"`
	// Drafts are the queries that closed without a question although nothing else has
	// their SQL. They can be reopened in the next run.
	Drafts []closedTab `json:"closedQueryDrafts,omitempty"`
}

type savedGroup struct {
	Active int     `json:"activeTabId"`
	Share  float32 `json:"share"`
}

const sessionVersion = 1

// sessionDelay gathers what is typed into one write, as the web client does.
const sessionDelay = 300 * time.Millisecond

// sessionFile keeps the session in the state directory. The other clients keep theirs in
// the storage of dbx-core; writing there would close the tabs that only they have.
type sessionFile struct {
	path    string
	kept    session // as of the last look
	waiting bool    // a write follows soon
	failed  bool    // the last write failed, and the user was told

	restored []*queryTab // of saved queries, to compare with the library once it is read

	mutex  sync.Mutex
	latest session
}

func newSessionFile(stateDir string) *sessionFile {
	return &sessionFile{path: filepath.Join(stateDir, "viva-session.json")}
}

// read is the session of the run before, which is empty in the first one.
func (f *sessionFile) read() (s session, err error) {
	data, err := os.ReadFile(f.path)
	if errors.Is(err, fs.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return s, err
	}
	if err := json.Unmarshal(data, &s); err != nil {
		return session{}, err
	}
	if s.Version != sessionVersion {
		return session{}, fmt.Errorf("version %d is not known", s.Version)
	}
	return s, nil
}

// setAside keeps a file that could not be used in full, before the next write replaces it,
// and returns its new name.
func (f *sessionFile) setAside() (string, error) {
	path := strings.TrimSuffix(f.path, ".json") + "-damaged-" + time.Now().Format("20060102-150405.000") + ".json"
	return path, os.Rename(f.path, path)
}

func (f *sessionFile) set(s session) {
	f.mutex.Lock()
	f.latest = s
	f.mutex.Unlock()
}

// write stores the last session given to set. The file is replaced as a whole: a run that
// ends in the middle of it leaves the one before.
func (f *sessionFile) write() error {
	f.mutex.Lock()
	defer f.mutex.Unlock()
	data, err := json.Marshal(f.latest)
	if err != nil {
		return err
	}
	file, err := os.CreateTemp(filepath.Dir(f.path), "viva-session-*.tmp") // which only the user can read
	if err != nil {
		return err
	}
	_, err = file.Write(data)
	err = errors.Join(err, file.Sync(), file.Close())
	if err == nil {
		err = os.Rename(file.Name(), f.path)
	}
	if err != nil {
		os.Remove(file.Name())
	}
	return err
}

// session is the tabs as they are now.
func (w *workspace) session() session {
	s := session{Version: sessionVersion, Tabs: make([]savedTab, 0, len(w.tabs))}
	for _, tab := range w.tabs {
		if !slices.Contains(w.quit.gone, tab) {
			s.Tabs = append(s.Tabs, saveTab(tab))
		}
	}
	if page := w.page(); page != nil {
		s.Active = page.head().id
	}
	s.Stacked = w.stacked
	for _, group := range w.groups {
		saved := savedGroup{Share: group.share}
		if group.active != nil {
			saved.Active = group.active.head().id
		}
		s.Groups = append(s.Groups, saved)
	}
	for _, closed := range w.closed {
		if closed.draft && prefs.RestoreTabs != restoreNone {
			s.Drafts = append(s.Drafts, closed)
		}
	}
	return s
}

// keepSession writes the session a moment after it changed.
func (w *workspace) keepSession() {
	f := w.sessionFile
	if f == nil || f.waiting {
		return
	}
	if reflect.DeepEqual(w.session(), f.kept) {
		return
	}
	f.waiting = true
	w.background.run(func() func() {
		time.Sleep(sessionDelay)
		return func() {
			f.waiting = false
			f.kept = w.session()
			f.set(f.kept)
			w.background.run(func() func() {
				err := f.write()
				return func() {
					if err != nil && !f.failed {
						w.report(fmt.Errorf("the open tabs could not be saved: %w", err))
					}
					f.failed = err != nil
				}
			})
		}
	})
}

// endSession writes the session as the window left it.
func (w *workspace) endSession() error {
	if w.sessionFile == nil {
		return nil
	}
	w.sessionFile.set(w.session())
	return w.sessionFile.write()
}

// restoreSession opens the tabs of the run before. It runs none of their SQL. Whatever is
// wrong with the file, the window opens and the file is kept.
func (w *workspace) restoreSession(stateDir string) {
	f := newSessionFile(stateDir)
	w.sessionFile = f
	saved, err := f.read()
	lost := w.openSession(saved)
	if err == nil && lost > 0 {
		err = fmt.Errorf("%d of the tabs could not be opened", lost)
	}
	if err == nil {
		f.kept = w.session()
		return
	}
	path, moving := f.setAside()
	if moving != nil {
		w.sessionFile = nil // nothing may replace the file then
		w.toaster.Show(trf("The tabs of the last session could not be restored: %s", err.Error()), trf("They are not saved in this run either: %s", moving.Error()), ui.ToastError)
		return
	}
	w.toaster.Show(trf("The tabs of the last session could not be restored: %s", err.Error()), trf("Their file is kept as %s", path), ui.ToastError)
}

// openSession opens the tabs of s and returns how many it could not.
func (w *workspace) openSession(s session) (lost int) {
	var shown tabPage
	w.stacked = s.Stacked
	for range min(len(s.Groups), maxGroups) {
		w.newGroup(len(w.groups))
	}
	groups := slices.Clone(w.groups)
	for _, saved := range s.Tabs {
		if !restores(saved.Pinned) && !saved.unsaved() {
			continue
		}
		// As in the web client, a query outlives its connection, which can come back.
		if saved.Kind != queryKind && w.connection(saved.ConnectionID) == nil {
			if bytes.Contains(saved.State, []byte(`"structureDraft"`)) {
				lost++
			}
			continue
		}
		tab := w.reopen(saved)
		if tab == nil {
			lost++
			if saved.SQL == "" {
				continue
			}
			// The text at least is something this client can show.
			saved.Kind, saved.Original = queryKind, new(string)
			tab = w.reopen(saved)
		}
		if saved.ID == s.Active {
			shown = tab
		}
		if saved.Group >= 0 && saved.Group < len(groups) {
			group := groups[saved.Group]
			tab.head().group = group
			if group.active == nil || saved.ID == s.Groups[saved.Group].Active {
				group.active = tab
			}
		}
		if !slices.ContainsFunc(w.tabs, func(other tabPage) bool { return other.head().id == saved.ID }) {
			tab.head().id = saved.ID // which keeps the order they were opened in
			w.nextTab = max(w.nextTab, saved.ID)
		}
		w.addTab(len(w.tabs), tab)
		if query, ok := tab.(*queryTab); ok && (query.savedID != "" || query.editor.path != "") {
			w.sessionFile.restored = append(w.sessionFile.restored, query)
		}
	}
	numberTabs(w.tabs)
	w.dropEmptyGroups()
	if len(w.groups) == len(s.Groups) && !slices.ContainsFunc(s.Groups, func(group savedGroup) bool { return !(group.Share > 0) }) {
		for i, group := range w.groups {
			group.share = s.Groups[i].Share
		}
	}
	if shown == nil && len(w.tabs) > 0 {
		shown = w.tabs[0]
	}
	if shown != nil {
		w.activate(shown)
	}
	for _, draft := range s.Drafts {
		if draft.Kind != queryKind {
			lost++
			continue
		}
		draft.draft = true
		w.closed = append(w.closed, draft)
	}
	return lost
}

// restores reports whether the next run opens a tab again, as the settings say.
func restores(pinned bool) bool {
	return prefs.RestoreTabs == restoreAll || prefs.RestoreTabs == restorePinned && pinned
}

// unsaved reports text that is only here. A quit asks about it when the tab is not to come
// back, so it is there after a run that ended without one.
func (s savedTab) unsaved() bool {
	return s.Kind == queryKind && s.Original != nil && strings.TrimSpace(s.SQL) != "" || bytes.Contains(s.State, []byte(`"structureDraft"`))
}

// refreshRestored brings restored tabs up to what their SQL was opened from, once that is
// read. SQL that is not there any more counts as changed, for the tab has the only copy.
func (w *workspace) refreshRestored() {
	f := w.sessionFile
	if f == nil || len(f.restored) == 0 || !w.library.loaded {
		return
	}
	restored := f.restored
	f.restored = nil
	for _, tab := range restored {
		if tab.editor.path != "" {
			w.background.run(func() func() {
				data, err := os.ReadFile(tab.editor.path)
				return func() { tab.refresh(string(data), err == nil && utf8.Valid(data)) }
			})
			continue
		}
		file := w.library.file(tab.savedID)
		if file == nil {
			tab.refresh("", false)
			tab.savedID = ""
			continue
		}
		tab.refresh(file.SQL, true)
	}
}

func (tab *queryTab) refresh(source string, found bool) {
	switch {
	case tab.editor.text() != tab.saved:
	case !found:
		tab.saved = ""
	case source != tab.saved:
		tab.editor.setText(source)
		tab.saved = source
	}
}

// declareReload is the page of a table that was not read since the tab was restored.
func (t *tablePage) declareReload() {
	read := t.tab.workspace.tab() == t.tab && ui.Shortcut(ui.Primary, "r")
	ui.Column().Fill().Items(ui.Center).Justify(ui.Center).Gap(12).Children(func() {
		ui.Icon(lucide.Inbox).Size(32, 32).Color(mutedInk.WithAlpha(0.6))
		ui.Text(tr("Table data needs to be reloaded.")).FontSize(14).LineHeight(20).Color(mutedInk)
		ui.Row().Gap(4).Items(ui.Center).Children(func() {
			tint := mutedInk.WithAlpha(0.7)
			ui.Text(tr("Press")).FontSize(12).Color(tint)
			for _, key := range keyCaps("Mod+R") {
				ui.Row().MinWidth(20).Height(18).PadX(6).Items(ui.Center).Justify(ui.Center).Radius(4).Border(1, hairline.WithAlpha(hairline.Alpha*0.6)).Background(muted.WithAlpha(muted.Alpha * 0.5)).
					Children(func() { ui.Text(key).FontSize(12).Mono().Color(mutedInk) })
			}
			ui.Text(tr("or click Refresh below to reload.")).FontSize(12).Color(tint)
		})
		button := ui.ButtonBase(tr("Refresh")).Height(28).PadX(10).Gap(6).Items(ui.Center).Radius(6).Background(paper).Border(1, hairline).
			Hover(ui.Look{}.Background(muted)).Focus(focusLook())
		button.Children(func() {
			ui.Icon(lucide.RefreshCcw).Size(14, 14).Color(mutedInk)
			ui.Text(tr("Refresh")).FontSize(13).Weight(gfx.WeightMedium).Color(mutedInk)
		})
		if button.Clicked() || read {
			ui.After(t.open)
		}
	})
}
