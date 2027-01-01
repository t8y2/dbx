package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// syncPage sends the connections, the saved SQL and the settings to a service or a file, and
// takes them from there. It does either only when it is told to: two clients that upload by
// themselves would take turns in replacing the snapshot of the other.
type syncPage struct {
	workspace *workspace
	places    syncPlaces
	read      bool

	saved    syncSecrets
	known    bool   // saved was read once
	savedFor string // the place it is of
	asking   string // the place it is being read for

	access, whole, secrets string // typed passwords: of the service, of a snippet, of the credentials
	show                   [3]bool
	remember, keepWhole    bool

	busy    string // what is under way
	message string
	failed  bool
	unseen  bool     // the message was not scrolled to yet
	copies  []string // of the data before each download, by when they were made
	back    string   // the copy to put back, once the user says so

	choice *syncChoice
}

var syncMethods = []struct {
	method      syncMethod
	tab, title  string
	icon        gfx.Icon
	description string
}{
	{webdavSync, "WebDAV", "WebDAV Sync", lucide.Cloud, "Upload or restore a DBX snapshot, including saved SQL library entries, from a WebDAV-compatible storage service."},
	{s3Sync, "S3", "S3 Sync", lucide.Cloud, "Upload or restore a DBX snapshot, including saved SQL library entries, from Amazon S3 or an S3-compatible service such as MinIO, Cloudflare R2, or Alibaba Cloud OSS."},
	{snippetSync, "Snippet Sync", "Snippet Sync", lucide.Cloud, "Store the same DBX snapshot in a private code snippet. The first upload creates a snippet and saves its ID."},
	{fileSync, "Local Backup", "Local Backup", lucide.HardDrive, "Export connections, saved SQL, and selected settings to a DBX backup file, then preview and selectively restore it."},
}

var snapshotFiles = []app.FileFilter{{Name: "DBX local backup", Pattern: "*.dbxbackup;*.zip"}}

func (w *workspace) stateFile(name func(stateDir string) string) string {
	return name(filepath.Dir(w.panes.file.path))
}

// followPlace reads what is saved for the place that is filled in now.
func (w *workspace) followPlace() {
	p := &w.settings.sync
	if !p.read {
		p.read = true
		w.readCopies()
		places, err := readSyncPlaces(w.stateFile(syncFile))
		p.places = places
		w.report(err)
	}
	name := p.places.name()
	if name == p.savedFor || name == p.asking {
		return
	}
	p.asking = name
	request := map[string]any{"place": p.places.place("")}
	w.background.run(func() func() {
		var saved syncSecrets
		err := w.core.call("sync.secrets", request, &saved)
		return func() {
			if p.asking != name {
				return
			}
			p.asking, p.savedFor = "", name
			if err != nil { // as of an address that is not complete yet
				saved = syncSecrets{SecretsPassphrase: p.saved.SecretsPassphrase}
			}
			if p.known { // the switch can be ahead of what is stored
				saved.WithSecrets = p.saved.WithSecrets
			}
			p.saved, p.known = saved, true
			p.remember, p.keepWhole = saved.Access, saved.SnippetPassphrase
			p.places.Snippet.ID = saved.SnippetID
		}
	})
}

// secretsChange is what to save and to forget before the service is used.
func (p *syncPage) secretsChange() map[string]any {
	change := map[string]any{"place": p.places.place("")}
	if p.remember && p.access != "" {
		change["access"] = p.access
	} else if !p.remember && p.saved.Access {
		change["forgetAccess"] = true
	}
	if p.places.Method == snippetSync {
		if p.keepWhole && p.whole != "" {
			change["snippetPassphrase"] = p.whole
		} else if !p.keepWhole && p.saved.SnippetPassphrase {
			change["forgetSnippetPassphrase"] = true
		}
		return change
	}
	change["withSecrets"] = p.saved.WithSecrets
	if p.saved.WithSecrets && strings.TrimSpace(p.secrets) != "" {
		change["secretsPassphrase"] = strings.TrimSpace(p.secrets)
	}
	return change
}

// at is the place and its passwords for one action.
func (p *syncPage) at() map[string]any {
	words := map[string]string{}
	if p.whole != "" && p.places.Method == snippetSync {
		words["snippet"] = p.whole
	}
	if secrets := strings.TrimSpace(p.secrets); secrets != "" {
		words["secrets"] = secrets
	}
	return map[string]any{"place": p.places.place(p.access), "passphrases": words}
}

// knowsSecrets reports whether there is a password for the credentials.
func (p *syncPage) knowsSecrets() bool {
	shared := p.places.Method == webdavSync || p.places.Method == s3Sync
	return strings.TrimSpace(p.secrets) != "" || shared && p.saved.SecretsPassphrase
}

// runSync does something with the place off the UI thread: work runs there and returns what
// to do with its result, after the fields and the passwords were saved.
func (w *workspace) runSync(kind string, work func() (func(), error)) {
	p := &w.settings.sync
	p.busy, p.message, p.failed = kind, "", false
	isFile := p.places.Method == fileSync
	file, places := w.stateFile(syncFile), p.encoded()
	change := p.secretsChange()
	w.background.run(func() func() {
		err := os.WriteFile(file, places, 0o600)
		if err == nil && !isFile {
			err = w.core.call("sync.changeSecrets", change, new(any))
		}
		var then func()
		if err == nil {
			then, err = work()
		}
		return func() {
			p.busy, p.savedFor = "", ""
			if err != nil {
				p.say(err.Error(), true)
				return
			}
			then()
		}
	})
}

func (p *syncPage) encoded() []byte {
	places, _ := json.Marshal(&p.places) // it has nothing that cannot be encoded
	return places
}

func (p *syncPage) say(message string, failed bool) {
	p.message, p.failed, p.unseen = message, failed, true
}

// done notes that the place was reached.
func (w *workspace) syncDone() {
	p := &w.settings.sync
	p.places.Last[p.places.name()] = time.Now().Truncate(time.Second)
	file, places := w.stateFile(syncFile), p.encoded()
	w.background.run(func() func() {
		err := os.WriteFile(file, places, 0o600)
		return func() { w.report(err) }
	})
}

func (w *workspace) testSync() {
	p := &w.settings.sync
	at := p.at()
	message := map[syncMethod]string{webdavSync: "WebDAV target is reachable.", s3Sync: "S3 bucket is reachable.", snippetSync: "The snippet sync target is accessible."}[p.places.Method]
	w.runSync("test", func() (func(), error) {
		err := w.core.call("sync.test", at, new(any))
		return func() { p.say(tr(message), false) }, err
	})
}

// chooseUpload shows what there is to send.
func (w *workspace) chooseUpload() {
	p := &w.settings.sync
	w.runSync("upload", func() (func(), error) {
		var catalog syncCatalog
		err := w.core.call("sync.local", struct{}{}, &catalog)
		return func() {
			p.choice = &syncChoice{catalog: catalog, method: p.places.Method, secrets: p.knowsSecrets()}
			p.choice.groups = syncGroups(&catalog, nil, p.choice.secrets && (p.saved.WithSecrets || p.places.Method == fileSync))
		}, err
	})
}

// chooseDownload reads a snapshot and shows what it would change.
func (w *workspace) chooseDownload() {
	p := &w.settings.sync
	at := p.at()
	if p.places.Method == fileSync {
		paths, err := app.OpenFiles(app.OpenFileOptions{Title: tr("Select a DBX local backup"), Filters: snapshotFiles})
		if errors.Is(err, app.ErrCanceled) || err == nil && len(paths) == 0 {
			return
		} else if err != nil {
			w.report(err)
			return
		}
		at["place"] = map[string]any{"kind": fileSync, "at": paths[0]}
	}
	w.runSync("download", func() (func(), error) {
		var fetched fetchedSnapshot
		err := w.core.call("sync.fetch", at, &fetched)
		return func() {
			p.choice = &syncChoice{catalog: fetched.Catalog, fetched: &fetched, method: p.places.Method, secrets: p.knowsSecrets()}
			p.choice.groups = syncGroups(&fetched.Catalog, fetched.Effects, p.choice.secrets && fetched.Catalog.Encrypted)
			if !fetched.Catalog.Encrypted { // there is nothing in that group
				p.choice.dropSecrets()
			}
		}, err
	})
}

// upload sends what is ticked.
func (w *workspace) uploadSnapshot(selection syncSelection) {
	p := &w.settings.sync
	request := p.at()
	request["selection"] = selection
	where := p.places.WebDAV.Path
	if p.places.Method == s3Sync {
		where = p.places.S3.Bucket + "/" + p.places.S3.ObjectKey
	}
	if p.places.Method == fileSync {
		path, err := app.SaveFile(app.SaveFileOptions{
			Title: tr("Choose where to save the local backup"), SuggestedName: "dbx-backup_" + time.Now().Format("2006-01-02_15-04-05") + ".dbxbackup",
			DefaultExtension: "dbxbackup", Filters: snapshotFiles,
		})
		if errors.Is(err, app.ErrCanceled) {
			return
		} else if err != nil {
			w.report(err)
			return
		}
		request["place"], where = map[string]any{"kind": fileSync, "at": path}, path
	}
	p.choice = nil
	w.runSync("upload", func() (func(), error) {
		var sent struct {
			Bytes int    `json:"bytes"`
			ID    string `json:"snippetId"`
		}
		err := w.core.call("sync.upload", request, &sent)
		return func() {
			switch p.places.Method {
			case snippetSync:
				p.places.Snippet.ID = sent.ID
				p.say(trf("Uploaded %d bytes to snippet %s.", sent.Bytes, sent.ID), false)
			case fileSync:
				p.say(trf("Exported %d bytes to %s.", sent.Bytes, where), false)
				return
			default:
				p.say(trf("Uploaded %d bytes to %s.", sent.Bytes, where), false)
			}
			w.syncDone()
		}, err
	})
}

// applySnapshot takes what is ticked from the snapshot on screen.
func (w *workspace) applySnapshot(selection syncSelection) {
	p := &w.settings.sync
	fetched := p.choice.fetched
	request := map[string]any{
		"id": fetched.ID, "selection": selection, "passphrases": p.at()["passphrases"],
		"saved": p.places.Method == webdavSync || p.places.Method == s3Sync,
	}
	p.choice = nil
	w.runSync("download", func() (func(), error) {
		var applied struct {
			Present bool `json:"secretsPresent"`
			Applied bool `json:"secretsApplied"`
		}
		if err := w.core.call("sync.apply", request, &applied); err != nil {
			return nil, err
		}
		_, take, err := w.readAfterSync()
		return func() {
			take()
			message := tr("The selected content was restored.")
			if applied.Applied {
				message += " " + tr("Encrypted secrets were restored.")
			} else if applied.Present {
				message += " " + tr("Encrypted secrets were present but were not restored.")
			}
			p.say(message+" "+tr("The data as it was before is kept, and can be put back below."), false)
			w.readCopies()
			if p.places.Method != fileSync {
				w.syncDone()
			}
		}, err
	})
}

func (w *workspace) readCopies() {
	p := &w.settings.sync
	w.background.run(func() func() {
		var copies []string
		err := w.core.call("sync.copies", struct{}{}, &copies)
		return func() {
			w.report(err)
			p.copies = copies
		}
	})
}

// copyTime is when a copy was made, as its name has it.
func copyTime(name string) string {
	at, err := time.Parse("2006-01-02_15-04-05.000", name)
	if err != nil {
		return name
	}
	return at.Format(time.DateTime)
}

// putBack makes everything what it was when a copy was made.
func (w *workspace) putBack(name string) {
	p := &w.settings.sync
	p.back, p.busy, p.message = "", "restore", ""
	w.background.run(func() func() {
		before, err := w.core.savedConnections()
		if err == nil {
			err = w.core.call("sync.restore", map[string]string{"name": name}, new(any))
		}
		var take func()
		var now []connection
		if err == nil {
			now, take, err = w.readAfterSync()
		}
		return func() {
			p.busy, p.savedFor, p.known = "", "", false
			if err != nil {
				p.say(err.Error(), true)
				return
			}
			take()
			for _, c := range before {
				if !slices.ContainsFunc(now, func(one connection) bool { return one.ID == c.ID }) {
					w.forgetConnection(c.ID)
				}
			}
			p.say(trf("The data of %s is back.", copyTime(name)), false)
			w.readCopies()
		}
	})
}

func (p *syncPage) declareCopies(w *workspace) {
	if len(p.copies) == 0 {
		return
	}
	ui.Row().FillWidth().Height(1).Shrink(0).Background(hairline)
	ui.Column().FillWidth().Gap(8).Children(func() {
		settingLabel("Data from before a download")
		for _, name := range p.copies {
			ui.Key(name)
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.Text(copyTime(name)).FontSize(13).Color(ink).Basis(0).Grow(1)
				if enabled(textButton(tr("Put back"), outlineButton, &lucide.RotateCcw), p.busy == "").Height(28).Clicked() {
					p.back = name
				}
			})
		}
	})
}

func (w *workspace) declarePutBack() {
	p := &w.settings.sync
	if p.back == "" {
		return
	}
	cancel, confirmed := false, false
	dismissed, closed := dialog{name: "put back", title: trf("Put back the data of %s?", copyTime(p.back)), width: 440}.declare(func() {
		ui.Wrap(tr("Connections, saved SQL, history and settings become what they were then. DBX first keeps a copy of the data as it is now.")).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
	}, func() {
		ui.Spacer()
		cancel = textButton(trIn("settings.syncSelectionCancel", "Cancel"), outlineButton, nil).Clicked()
		confirmed = textButton(tr("Put back"), primaryButton, nil).Clicked()
	})
	if confirmed {
		name := p.back
		ui.After(func() { w.putBack(name) })
	} else if dismissed || closed || cancel {
		p.back = ""
	}
}

// readAfterSync reads what a snapshot can have changed, and returns what shows it.
func (w *workspace) readAfterSync() (now []connection, show func(), err error) {
	connections, err := w.core.savedConnections()
	var groups storedGroups
	databases := map[string]storedDatabaseGroups{}
	err = errors.Join(err, w.core.call("groups.load", struct{}{}, &groups), w.core.call("groups.databases", struct{}{}, &databases))
	stored, failure := w.core.settings()
	mode, failed := w.core.themeMode()
	return connections, func() {
		for _, c := range connections {
			w.putConnection(c)
		}
		w.sidebar.takeGroups(groups)
		w.sidebar.takeDatabaseGroups(databases)
		s := &w.settings
		untouched := !s.changed()
		s.stored = stored
		w.usePreferences(readPreferences(stored.Editor))
		_ = json.Unmarshal(stored.Editor, &formats)
		if untouched {
			s.edit(s.current())
		}
		w.look.use(mode)
		w.report(w.useLanguage())
		w.loadLibrary()
		w.loadAI()
	}, errors.Join(err, failure, failed)
}

func (w *workspace) declareSyncSettings() {
	p := &w.settings.sync
	p.workspace = w
	w.followPlace()
	working := p.busy != ""
	ui.Row().FillWidth().Shrink(0).Height(36).Pad(3).Gap(3).Radius(8).Background(muted).Children(func() {
		for _, method := range syncMethods {
			tab, tint := ui.ButtonBase(tr(method.tab)).FillHeight().Basis(0).Grow(1).Center().Radius(6).Focus(focusLook()).Disabled(working), mutedInk
			if method.method == p.places.Method {
				tab.Background(raised).Shadow(gfx.ShadowSM)
				tint = ink
			}
			tab.Children(func() {
				ui.Text(tr(method.tab)).FontSize(13).Weight(gfx.WeightMedium).Color(tint).Ellipsis()
			})
			if tab.Clicked() && method.method != p.places.Method {
				p.places.Method = method.method
				p.access, p.whole, p.secrets, p.message = "", "", "", ""
			}
		}
	})
	ui.Key(string(p.places.Method))
	ui.Column().FillWidth().Shrink(0).Gap(16).Children(func() {
		for _, method := range syncMethods {
			if method.method == p.places.Method {
				ui.Column().FillWidth().Gap(6).Children(func() {
					ui.Row().Gap(8).Items(ui.Center).Children(func() {
						ui.Icon(method.icon).Size(16, 16).Color(ink)
						settingLabel(method.title)
						if method.method == snippetSync && textButton(tr("Setup guide"), quietButton, &lucide.ExternalLink).Height(24).Clicked() {
							w.openURL("https://dbxio.com/" + websiteLanguage() + "/docs/cloud-sync")
						}
					})
					formNote(method.description)
				})
			}
		}
		switch p.places.Method {
		case webdavSync:
			p.declareWebDAV()
		case s3Sync:
			p.declareS3()
		case snippetSync:
			p.declareSnippet()
		case fileSync:
			p.declareSecret(2, "Sync password", &p.secrets, false)
			formNote("Sensitive information is encrypted with this password. Enter it to export or restore sensitive information; leave it empty to exclude or skip it. The password is not saved.")
		}
		if p.places.Method != fileSync {
			p.declareLast()
		}
		if p.places.Method != fileSync {
			formNote("Automatic upload is off in this preview: a snapshot is sent only when you press Upload.")
		}
		p.declareActions(w)
		p.declareResult(w)
		p.declareCopies(w)
		if p.places.Method != fileSync {
			ui.Row().FillWidth().Height(1).Shrink(0).Background(hairline)
			p.declareSharedSecrets(w)
		}
	})
}

// syncField is a text field under its name, with a note below it.
func syncField(label, hint, note string, value *string) {
	ui.Column().FillWidth().Gap(6).Children(func() {
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
		ui.TextField(value, tr(label), hint).FillWidth().Height(32).FontSize(13)
		if note != "" {
			formNote(note)
		}
	})
}

// declareSecret is the field of a password. One that is saved is not shown and can be
// cleared; the field reports that.
func (p *syncPage) declareSecret(at int, label string, value *string, saved bool) (cleared bool) {
	ui.Key(label)
	ui.Column().FillWidth().Gap(6).Children(func() {
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
		ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
			if saved {
				ui.TextField(new(string), tr(label), "••••••••").Basis(0).Grow(1).Height(32).FontSize(13).Disabled(true)
				cleared = toolIcon(tr("Clear saved password"), lucide.X, mutedInk).Size(28, 28).Clicked()
				return
			}
			passwordField(value, &p.show[at], label, "").Basis(0).Grow(1).FontSize(13)
		})
	})
	return cleared
}

// forget makes the core forget a saved password.
func (w *workspace) forgetSecret(name string) {
	p := &w.settings.sync
	change := map[string]any{"place": p.places.place(""), name: true}
	w.background.run(func() func() {
		err := w.core.call("sync.changeSecrets", change, new(any))
		return func() {
			w.report(err)
			p.savedFor = ""
		}
	})
}

func syncTick(label string, on *bool) {
	ui.Checkbox(on, tr(label)).FontSize(12).Weight(gfx.WeightRegular).Gap(8)
}

func (p *syncPage) declareAccess(label, remember, note string) {
	w := p.workspace
	ui.Column().FillWidth().Gap(8).Children(func() {
		if p.declareSecret(0, label, &p.access, p.saved.Access) {
			w.forgetSecret("forgetAccess")
		}
		syncTick(remember, &p.remember)
		formNote(note)
	})
}

func (p *syncPage) declareWebDAV() {
	at := &p.places.WebDAV
	syncField("WebDAV URL", "https://example.com/remote.php/dav/files/user/", "", &at.Endpoint)
	ui.Grid(300).FillWidth().Gap(16).Children(func() {
		syncField("Username", "", "", &at.Username)
		p.declareAccess("Password", "Remember WebDAV app password", "The password is encrypted and stored in the current DBX instance only. It is not synced to WebDAV and does not replace the sync password.")
		syncField("Remote snapshot path", defaultSnapshotPath, "DBX creates missing parent folders. End the path with .zip to upload a ZIP snapshot (for example DBX/sync/snapshot.zip); other paths use JSON. All devices must use the same path and support the selected format.", &at.Path)
		syncField("User-Agent", "Zotero/10.0.0", "Optional. Some WebDAV services require a matching client User-Agent (for example Zotero/10.0.0) and may also restrict file types. Setting this alone does not guarantee access. Leave empty to send no User-Agent.", &at.UserAgent)
	})
}

func (p *syncPage) declareS3() {
	at := &p.places.S3
	ui.Grid(300).FillWidth().Gap(16).Children(func() {
		syncField("Endpoint", "https://s3.us-east-1.amazonaws.com", "Leave empty to use the AWS regional endpoint. For MinIO, R2, OSS, and other S3-compatible services, enter the service URL.", &at.Endpoint)
		syncField("Region", "us-east-1", "Defaults to us-east-1. Cloudflare R2 uses auto.", &at.Region)
		syncField("Bucket", "", "", &at.Bucket)
		syncField("Access key ID", "", "", &at.KeyID)
		p.declareAccess("Secret access key", "Remember secret access key", "The secret access key is encrypted and stored in the current DBX instance only. It is not uploaded to S3 and does not replace the sync password.")
		syncField("Object key", defaultSnapshotPath, "End the key with .zip to upload a ZIP snapshot (for example DBX/sync/snapshot.zip); other keys use JSON. All devices must use the same bucket and key.", &at.ObjectKey)
	})
	ui.Column().FillWidth().Gap(6).Children(func() {
		syncTick("Use path-style addressing", &at.PathStyle)
		formNote("Address the bucket as endpoint/bucket instead of bucket.endpoint. Most self-hosted services such as MinIO require this. Bucket names containing dots always use path style.")
	})
}

var snippetProviders = map[string]string{"github": "GitHub Gist", "gitee": "Gitee Snippets", "gitlab": "GitLab Snippets"}

func (p *syncPage) declareSnippet() {
	at := &p.places.Snippet
	w := p.workspace
	ui.Grid(300).FillWidth().Gap(16).Children(func() {
		ui.Column().FillWidth().Gap(6).Children(func() {
			ui.Text(trIn("settings.syncSnippetProvider", "Provider")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
			before := at.Provider
			if ui.Select(&at.Provider, []string{"github", "gitee", "gitlab"}, func(one string) string { return tr(snippetProviders[one]) }).Label(trIn("settings.syncSnippetProvider", "Provider")).FillWidth().Height(32).Changed() && before != at.Provider {
				p.access, p.whole, at.ID = "", "", ""
			}
		})
		if at.Provider == "gitlab" {
			note := ""
			if strings.HasPrefix(at.Instance, "http://") {
				note = "HTTP sends the access token in cleartext. Use it only on a trusted internal network; prefer HTTPS."
			}
			syncField("GitLab instance URL", "https://gitlab.example.com", note, &at.Instance)
		}
		syncField("Snippet ID", tr("Leave empty for the first upload"), "", &at.ID)
		p.declareAccess("Access token", "Store encrypted on this device", "GitHub tokens need Gists write permission; GitLab personal access tokens need api scope.")
		ui.Column().FillWidth().Gap(8).Children(func() {
			if p.declareSecret(1, "Snippet encryption password", &p.whole, p.saved.SnippetPassphrase) {
				w.forgetSecret("forgetSnippetPassphrase")
			}
			syncTick("Store the encryption password securely on this device", &p.keepWhole)
			formNote("Encrypts the complete snippet snapshot. It is separate from the password for synced credentials.")
		})
	})
}

// declareSharedSecrets is the password of the credentials in a snapshot.
func (p *syncPage) declareSharedSecrets(w *workspace) {
	if p.places.Method == snippetSync {
		p.declareSecret(2, "Synced credentials password", &p.secrets, false)
		formNote("This password encrypts the credentials in a snippet. It is not saved. Without it a snapshot has no credentials.")
		return
	}
	settingCard("Sync encrypted secrets", tr("For WebDAV and S3, this password encrypts included credentials. GitHub, Gitee, and GitLab snippets use independent encryption and credential controls."), func() {
		settingSwitch("Sync encrypted secrets", &p.saved.WithSecrets, 32, 18)
	})
	formNote("By default, DBX syncs connection details and settings only. Database passwords, SSH passwords, proxy passwords, HTTP tunnel tokens, connection strings, and AI API keys stay local.")
	if p.saved.WithSecrets {
		if p.declareSecret(2, "Sync password", &p.secrets, p.saved.SecretsPassphrase) {
			w.forgetSecret("forgetSecretsPassphrase")
		}
		formNote("This password is only used to encrypt and restore sensitive data. It is encrypted in the current DBX instance; enter it again in other instances.")
	}
}

func (p *syncPage) declareLast() {
	last := tr("No successful sync yet")
	if at, known := p.places.Last[p.places.name()]; known {
		last = at.Local().Format(time.DateTime)
	}
	ui.Text(trf("Last successful sync: %s", last)).FontSize(12).Color(mutedInk)
}

// declareResult tells how the last action went, and scrolls to it once.
func (p *syncPage) declareResult(w *workspace) {
	if p.message == "" {
		return
	}
	tint := success
	if p.failed {
		tint = danger
	}
	result := ui.Column().FillWidth().PadX(12).PadY(8).Gap(6).Radius(6).Border(1, tint.WithAlpha(0.4)).Background(tint.WithAlpha(0.08))
	if p.unseen {
		reveal(w.settings.find.content, result, func() { p.unseen = false })
	}
	result.Children(func() {
		ui.Wrap(p.message).FontSize(13).LineHeight(18).Color(tint).FillWidth()
	})
}

func (p *syncPage) declareActions(w *workspace) {
	ready := p.busy == "" && p.places.ready() && p.asking == ""
	upload, download := "Upload", "Download"
	if p.places.Method == fileSync {
		upload, download = "Export backup", "Import backup"
	}
	canRead := ready && (p.places.Method != snippetSync || strings.TrimSpace(p.places.Snippet.ID) != "")
	canSend := ready && (p.places.Method != snippetSync || p.whole != "" || p.saved.SnippetPassphrase)
	ui.Flow().FillWidth().Gap(8).Justify(ui.End).Children(func() {
		if p.places.Method != fileSync && enabled(spinning(textButton(tr("Test"), outlineButton, nil), p.busy == "test"), ready).Clicked() {
			ui.After(w.testSync)
		}
		if enabled(spinning(textButton(tr(download), outlineButton, &lucide.Download), p.busy == "download"), canRead).Clicked() {
			ui.After(w.chooseDownload)
		}
		if enabled(spinning(textButton(tr(upload), primaryButton, &lucide.Upload), p.busy == "upload"), canSend).Clicked() {
			ui.After(w.chooseUpload)
		}
	})
}
