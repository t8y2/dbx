package main

import (
	"cmp"
	"path/filepath"
	"slices"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

type nacosTransferMode uint8

const (
	exportTransfer nacosTransferMode = iota
	importTransfer
	copyTransfer
)

// The configurations a transfer is about.
const (
	pickedScope    = "selected"
	filteredScope  = "filtered"
	namespaceScope = "namespace"
)

// What happens to a configuration the target has too.
const (
	abortPolicy     = "ABORT"
	skipPolicy      = "SKIP"
	overwritePolicy = "OVERWRITE"
)

type nacosSelector struct {
	Namespace string            `json:"namespace"`
	Scope     string            `json:"scope"`
	Keys      []nacosConfigKey  `json:"keys,omitempty"`
	Query     *nacosConfigQuery `json:"query,omitempty"`
}

// nacosPlan is what a transfer is going to do.
type nacosPlan struct {
	Hash      string            `json:"planHash"`
	Total     int               `json:"total"`
	Created   int               `json:"created"`
	Conflicts int               `json:"conflicts"`
	Invalid   int               `json:"invalid"`
	Items     []nacosPlanResult `json:"items"`
}

type nacosPlanResult struct {
	nacosConfigKey
	Status  string `json:"status"`
	Message string `json:"message"`
	Diff    *struct {
		Before string `json:"beforeContent"`
		After  string `json:"afterContent"`
	} `json:"diff"`
}

// nacosReport is what a transfer did.
type nacosReport struct {
	Total       int               `json:"total"`
	Created     int               `json:"created"`
	Overwritten int               `json:"overwritten"`
	Skipped     int               `json:"skipped"`
	Failed      int               `json:"failed"`
	Aborted     bool              `json:"aborted"`
	Partial     bool              `json:"partial"`
	Cancelled   bool              `json:"cancelled"`
	Items       []nacosPlanResult `json:"items"`
}

func (r *nacosReport) written() int { return r.Created + r.Overwritten }

// summary says in a sentence how a transfer went, with the color of that.
func (r *nacosReport) summary() (string, gfx.Color) {
	written := r.written()
	processed := written + r.Skipped + r.Failed
	switch {
	case r.Failed > 0 && !r.Aborted && !r.Cancelled:
		return trf("Sync partially completed: %d written, %d failed", written, r.Failed), danger
	case r.Aborted:
		return tr("Sync not run: a conflict prevented all writes"), amberStrong
	case r.Cancelled:
		return trf("Sync cancelled: %d/%d processed", processed, r.Total), amberStrong
	case r.Partial:
		return trf("Sync incomplete: %d/%d processed", processed, r.Total), amberStrong
	case r.Skipped > 0:
		return trf("Sync complete: %d written, %d skipped", written, r.Skipped), successInk
	}
	return trf("Sync complete: %d written", written), successInk
}

// nacosRenaming gives a configuration another name in the target.
type nacosRenaming struct {
	Group  string `json:"sourceGroup"`
	DataID string `json:"sourceDataId"`
	Target string `json:"targetDataId"`
}

type nacosTransferRequest struct {
	Operation string          `json:"operationId"`
	From      string          `json:"sourceConnectionId"`
	To        string          `json:"targetConnectionId"`
	Source    nacosSelector   `json:"source"`
	Namespace string          `json:"targetNamespace"`
	Group     string          `json:"targetGroup,omitempty"`
	Renamings []nacosRenaming `json:"dataIdMappings,omitempty"`
	Policy    string          `json:"conflictPolicy"`
	Hash      string          `json:"planHash,omitempty"`
}

// nacosTransfer moves many configurations: into an archive, out of one, or to another
// namespace (NacosConfigBatchDialog.vue). The last two are planned first.
type nacosTransfer struct {
	page *nacosConsole
	open bool
	mode nacosTransferMode

	scope  string
	policy string
	path   string // of the archive to import

	connection string // the target
	namespaces []nacosNamespace
	namespace  *string // the ID of the target, or nil while none is chosen
	loads      int
	group      string
	renamings  []nacosRenaming

	busy    bool
	runs    int
	sent    nacosTransferRequest // what was planned
	plan    *nacosPlan
	report  *nacosReport
	failure string
	lines   ui.ListState
}

func (t *nacosTransfer) show(mode nacosTransferMode) {
	p := t.page
	*t = nacosTransfer{page: p, open: true, mode: mode, scope: filteredScope, policy: abortPolicy, runs: t.runs + 1, loads: t.loads + 1}
	for _, key := range p.configs.pickedKeys() {
		t.scope = pickedScope
		t.renamings = append(t.renamings, nacosRenaming{Group: key.Group, DataID: key.DataID})
	}
	if mode != copyTransfer {
		return
	}
	if targets := t.targets(); slices.Contains(targets, p.at.ConnectionID) {
		t.connection = p.at.ConnectionID
	} else if len(targets) > 0 {
		t.connection = targets[0]
	}
	t.readNamespaces()
}

// targets are the connections to Nacos that can be written to.
func (t *nacosTransfer) targets() (ids []string) {
	w := t.page.workspace
	for i := range w.connections {
		if c := &w.connections[i]; c.DatabaseType == "nacos" && !w.readOnlyNow(c.ID) {
			ids = append(ids, c.ID)
		}
	}
	return ids
}

func (t *nacosTransfer) readNamespaces() {
	t.loads++
	load := t.loads
	t.namespaces, t.namespace = nil, nil
	if t.connection == "" {
		return
	}
	askNacos(t.page.workspace, "namespaces", t.connection, nil, func(listed []nacosNamespace, err error) {
		if t.loads != load {
			return
		}
		if err != nil {
			t.failure = err.Error()
			return
		}
		for _, n := range nacosNamespaces(listed) {
			if t.connection != t.page.at.ConnectionID || publicNamespace(n.ID) != publicNamespace(t.page.at.Database) {
				t.namespaces = append(t.namespaces, n)
			}
		}
		if len(t.namespaces) > 0 {
			t.namespace = &t.namespaces[0].ID
		}
	})
}

// forget reads the namespaces again after those of a connection have changed.
func (t *nacosTransfer) forget(connectionID string) {
	if t.open && t.mode == copyTransfer && t.connection == connectionID {
		t.readNamespaces()
	}
}

// reset drops a plan that is not about what is chosen any more.
func (t *nacosTransfer) reset() {
	t.runs++
	t.plan, t.report, t.failure = nil, nil, ""
}

func (t *nacosTransfer) selector() nacosSelector {
	c := &t.page.configs
	selector := nacosSelector{Namespace: t.page.at.Database, Scope: t.scope}
	switch t.scope {
	case pickedScope:
		selector.Keys = c.pickedKeys()
	case filteredScope:
		query := c.query()
		selector.Query = &query
	}
	return selector
}

func (t *nacosTransfer) ready() bool {
	picked := t.scope != pickedScope || len(t.page.configs.picked) > 0
	switch t.mode {
	case importTransfer:
		return t.path != ""
	case copyTransfer:
		return picked && t.connection != "" && t.namespace != nil
	}
	return picked
}

func (t *nacosTransfer) chooseArchive() {
	w := t.page.workspace
	paths, err := app.OpenFiles(app.OpenFileOptions{Filters: []app.FileFilter{{Name: "Nacos ZIP", Pattern: "*.zip"}}})
	if err != nil {
		w.reportPicker(err)
		return
	}
	if len(paths) > 0 {
		t.reset()
		t.path = paths[0]
	}
}

func (t *nacosTransfer) export() {
	p, w := t.page, t.page.workspace
	path, err := app.SaveFile(app.SaveFileOptions{
		SuggestedName: p.label() + "-nacos-configs.zip", DefaultExtension: "zip", Filters: []app.FileFilter{{Name: "ZIP Archive", Pattern: "*.zip"}},
	})
	if err != nil {
		w.reportPicker(err)
		return
	}
	if path == "" {
		return
	}
	t.busy, t.failure = true, ""
	request := map[string]any{"selector": t.selector(), "path": path}
	askNacos(w, "export", p.at.ConnectionID, request, func(_ any, err error) {
		if t.busy = false; err != nil {
			t.failure = err.Error()
			return
		}
		t.open = false
		w.toast(trf("Exported to %s", path))
	})
}

type nacosArchive struct {
	Namespace string `json:"namespace"`
	Path      string `json:"path"`
	Operation string `json:"operationId,omitempty"`
	Hash      string `json:"planHash,omitempty"`
	Policy    string `json:"conflictPolicy,omitempty"`
}

func (t *nacosTransfer) preview() {
	p, w := t.page, t.page.workspace
	t.reset()
	t.busy = true
	run := t.runs
	done := func(plan *nacosPlan, err error) {
		t.busy = false
		if t.runs != run {
			return
		}
		if err != nil {
			t.failure = err.Error()
			return
		}
		t.plan = plan
	}
	if t.mode == importTransfer {
		askNacos(w, "previewImport", p.at.ConnectionID, nacosArchive{Namespace: p.at.Database, Path: t.path}, done)
		return
	}
	t.sent = nacosTransferRequest{
		Operation: "nacos-copy-preview-" + randomID(), From: p.at.ConnectionID, To: t.connection, Source: t.selector(), Namespace: *t.namespace, Group: strings.TrimSpace(t.group), Policy: t.policy,
	}
	if t.scope == pickedScope {
		for _, renaming := range t.renamings {
			if renaming.Target = strings.TrimSpace(renaming.Target); renaming.Target != "" && renaming.Target != renaming.DataID {
				t.sent.Renamings = append(t.sent.Renamings, renaming)
			}
		}
	}
	callTransfer(w, "nacos.previewTransfer", t.sent, done)
}

// callTransfer runs a method that is about two connections.
func callTransfer[T any](w *workspace, method string, request nacosTransferRequest, then func(reply *T, err error)) {
	w.background.run(func() func() {
		reply := new(T)
		err := w.core.call(method, request, reply)
		return func() { then(reply, err) }
	})
}

// apply does what was planned, once the user has agreed to what it may take away.
func (t *nacosTransfer) apply() {
	p, w := t.page, t.page.workspace
	at, name := p.at, "Batch import"
	if t.mode == copyTransfer {
		at, name = target{ConnectionID: t.sent.To, Database: t.sent.Namespace}, "Config sync"
	}
	if t.policy != overwritePolicy {
		w.guardNacos(at, name, t.run)
		return
	}
	w.askNacosLoss(at, redisQuestion{
		title: name, message: "Overwrite all conflicting configs in the target namespace? This cannot be rolled back automatically.", action: "Overwrite target", proceed: t.run,
	})
}

func (t *nacosTransfer) run() {
	p, w := t.page, t.page.workspace
	if t.plan == nil {
		return
	}
	t.busy, t.failure = true, ""
	done := func(report *nacosReport, err error) {
		if t.busy = false; err != nil {
			if t.failure = err.Error(); strings.Contains(t.failure, "stalePreview") {
				t.plan, t.failure = nil, tr("The preview is stale. Run preview again.")
			}
			return
		}
		t.plan, t.report = nil, report
		clear(p.configs.picked)
		p.configs.load(1)
		for _, tab := range w.tabs { // the target can be open beside this one
			if other, ok := tab.(*nacosConsole); ok && other != p && other.asked && t.mode == copyTransfer && other.at.ConnectionID == t.sent.To && publicNamespace(other.at.Database) == publicNamespace(t.sent.Namespace) {
				other.configs.load(other.configs.page)
			}
		}
	}
	if t.mode == importTransfer {
		archive := nacosArchive{p.at.Database, t.path, "nacos-import-" + randomID(), t.plan.Hash, t.policy}
		askNacos(w, "import", p.at.ConnectionID, archive, done)
		return
	}
	request := t.sent
	request.Operation, request.Policy, request.Hash = "nacos-copy-"+randomID(), t.policy, t.plan.Hash
	callTransfer(w, "nacos.transfer", request, done)
}

func (t *nacosTransfer) declare() {
	if !t.open {
		return
	}
	title, about := "Batch export Nacos configs", "Create a Nacos console compatible ZIP. It contains decrypted plaintext configuration and must be stored securely."
	switch t.mode {
	case importTransfer:
		title, about = "Batch import Nacos configs", "Safely parse the archive and preview conflicts before publishing each item into the current namespace."
	case copyTransfer:
		title, about = "Sync configs to another namespace", "Sync uses one-way copy semantics and never deletes or changes source configs. Target conflicts use the selected policy."
	}
	left := false
	var act func()
	dismissed, closed := dialog{title: tr(title), width: 768}.declare(func() {
		ui.Column().FillWidth().Gap(16).Children(func() {
			ui.Wrap(tr(about)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			if t.mode != importTransfer {
				t.declareScope()
			} else {
				t.declareArchive()
			}
			if t.mode == copyTransfer {
				t.declareTarget()
			}
			if t.mode != exportTransfer {
				t.declarePolicy()
			}
			if t.plan != nil {
				t.declarePlan()
			}
			if t.report != nil {
				t.declareReport()
			}
			if t.failure != "" {
				ui.Wrap(t.failure).FontSize(12).Color(danger).FillWidth().PadX(12).PadY(8).Radius(6).Border(1, danger.WithAlpha(0.3)).Background(danger.WithAlpha(0.05))
			}
		})
	}, func() {
		ui.Spacer()
		left = enabled(textButton(tr("Close"), outlineButton, nil), !t.busy).Clicked()
		button := func(label string, kind buttonKind, icon *gfx.Icon, on bool, do func()) {
			if enabled(textButton(tr(label), kind, icon), on && !t.busy).Clicked() {
				act = do
			}
		}
		switch {
		case t.report != nil:
		case t.mode == exportTransfer:
			button("Export ZIP", primaryButton, &lucide.Archive, t.ready(), t.export)
		case t.plan == nil:
			button("Preview", primaryButton, nil, t.ready(), t.preview)
		default:
			kind := primaryButton
			if t.policy == overwritePolicy {
				kind = dangerButton
			}
			button("Apply", kind, nil, t.plan.Invalid == 0 && (t.policy != abortPolicy || t.plan.Conflicts == 0), t.apply)
		}
	})
	if act != nil {
		ui.After(act)
	} else if (left || dismissed || closed) && !t.busy {
		t.open = false
		t.runs++
		t.loads++
	}
}

func sectionTitle(text string) {
	ui.Text(tr(text)).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink)
}

func (t *nacosTransfer) declareScope() {
	ui.Column().FillWidth().Gap(8).Children(func() {
		sectionTitle("Config scope")
		before := t.scope
		for _, option := range [][2]string{
			{pickedScope, trf("Selected configs (%d)", len(t.page.configs.picked))}, {filteredScope, trf("All matching the current filter (estimated %d)", t.page.configs.total)}, {namespaceScope, tr("All configs in this namespace")},
		} {
			ui.Key(option[0])
			radioLine(&t.scope, option[0], option[1], 14, func() ui.Box { return ui.Text(option[1]).FontSize(14).Color(ink) })
		}
		if before != t.scope {
			ui.After(t.reset)
		}
	})
}

func (t *nacosTransfer) declareArchive() {
	ui.Column().FillWidth().Pad(12).Gap(12).Radius(6).Border(1, hairline).Children(func() {
		ui.Row().FillWidth().Gap(12).Items(ui.Center).Children(func() {
			ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
				sectionTitle("Nacos ZIP archive")
				name := tr("No ZIP selected")
				if t.path != "" {
					name = filepath.Base(t.path)
				}
				ui.Text(name).FontSize(12).Color(mutedInk).Ellipsis()
			})
			if enabled(pageButton("Choose ZIP", &lucide.FileUp, outlineButton).Height(32), !t.busy).Clicked() {
				ui.After(t.chooseArchive)
			}
		})
		warningLine(tr("A compatible ZIP may contain plaintext database passwords, keys, and other secrets. Import trusted archives only."))
	})
}

func (t *nacosTransfer) declareTarget() {
	w := t.page.workspace
	targets := t.targets()
	connection, group := t.connection, t.group
	namespace := ""
	if t.namespace != nil {
		namespace = "+" + *t.namespace // so that the default one is a choice and not none
	}
	before := namespace
	inColumns(2, 2, func(i int) {
		ui.Column().FillWidth().Gap(8).Children(func() {
			if i == 0 {
				sectionTitle("Target connection")
				choice("Target connection", "Choose a target Nacos connection", &connection, targets, w.connectionName).Height(36).FontSize(14).Disabled(t.busy || len(targets) == 0)
				if len(targets) == 0 {
					hint("No writable Nacos connections are available. Add one or remove the target connection's read-only setting.")
				}
				return
			}
			sectionTitle("Target namespace")
			ids, names := []string{}, map[string]string{}
			for _, n := range t.namespaces {
				ids = append(ids, "+"+n.ID)
				names["+"+n.ID] = n.label()
			}
			choice("Target namespace", "Choose another namespace", &namespace, ids, func(id string) string { return names[id] }).Height(36).FontSize(14).Disabled(t.busy || t.connection == "")
		})
	})
	ui.Column().FillWidth().Gap(8).Children(func() {
		sectionTitle("Target group (optional)")
		ui.TextField(&t.group, tr("Target group (optional)"), tr("Same as source group")).FillWidth().Height(36).Disabled(t.busy)
	})
	renamed := false
	if t.scope == pickedScope && len(t.renamings) > 0 {
		renamed = t.declareRenamings()
	}
	ui.Wrap(tr("Sync uses one-way copy semantics. Source namespace configs stay unchanged.")).FontSize(12).Color(mutedInk).FillWidth()
	if connection != t.connection {
		t.connection = connection
		ui.After(func() {
			t.reset()
			t.readNamespaces()
		})
	} else if namespace != before {
		id := namespace[1:]
		t.namespace = &id
		ui.After(t.reset)
	} else if (group != t.group || renamed) && (t.plan != nil || t.report != nil || t.failure != "") {
		t.reset()
		ui.Canvas().RequestFrame()
	}
}

// declareRenamings are the other names for the configurations that were picked. It reports
// whether one was changed.
func (t *nacosTransfer) declareRenamings() (changed bool) {
	ui.Column().FillWidth().Gap(8).Children(func() {
		sectionTitle("Target Data IDs (optional)")
		ui.Wrap(tr("Selected configs can be renamed individually. Leave a field blank to keep its source Data ID.")).FontSize(12).Color(mutedInk).FillWidth()
		ui.Scroll().FillWidth().MaxHeight(208).Radius(6).Border(1, hairline).Children(func() {
			ui.Column().FillWidth().Pad(8).Gap(8).Children(func() {
				for i := range t.renamings {
					renaming := &t.renamings[i]
					ui.KeyInt(i)
					ui.Row().FillWidth().Pad(8).Gap(8).Radius(6).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
						ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
							ui.Text(renaming.DataID).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
							ui.Text(renaming.Group).FontSize(12).LineHeight(16).Color(mutedInk).Ellipsis()
						})
						before := renaming.Target
						ui.TextField(&renaming.Target, renaming.DataID, renaming.DataID).Basis(0).Grow(1).Height(34).Disabled(t.busy)
						changed = changed || renaming.Target != before
					})
				}
			})
		})
	})
	return changed
}

func (t *nacosTransfer) declarePolicy() {
	ui.Column().FillWidth().Gap(8).Children(func() {
		sectionTitle("Conflict policy")
		options := [][3]string{
			{abortPolicy, "Abort on conflict", "Write nothing when preview finds a conflict"}, {skipPolicy, "Skip conflicts", "Create only configs absent from the target"},
			{overwritePolicy, "Overwrite target", "Replace same-key target configs with the source"},
		}
		ui.Row().FillWidth().Gap(8).Items(ui.Stretch).Children(func() {
			for _, option := range options {
				if optionCard(option[1], tr(option[2]), nil, t.policy == option[0]).Clicked() && !t.busy {
					t.policy = option[0]
					ui.Canvas().RequestFrame()
				}
			}
		})
		if t.policy == overwritePolicy {
			warningLine(tr("Overwrite changes published target configs and requires one more confirmation."))
		}
	})
}

func statusLabel(status string) (string, gfx.Color) {
	switch status {
	case "create":
		return tr("Will create"), successInk
	case "created":
		return tr("Created"), successInk
	case "overwritten":
		return tr("Overwritten"), successInk
	case "exported":
		return tr("Exported"), successInk
	case "conflict":
		return tr("Conflict"), amberStrong
	case "skipped":
		return tr("Skipped"), amberStrong
	case "aborted":
		return tr("Not run"), amberStrong
	case "invalid":
		return tr("Invalid"), danger
	case "failed":
		return tr("Failed"), danger
	}
	return status, mutedInk
}

func (t *nacosTransfer) declarePlan() {
	ui.Column().FillWidth().Gap(8).Children(func() {
		ui.Flow().FillWidth().Gap(8).Children(func() {
			nacosBadge(trf("%d total", t.plan.Total), ink, hairline)
			nacosBadge(trf("%d new", t.plan.Created), successInk, hairline)
			nacosBadge(trf("%d conflicts", t.plan.Conflicts), amberStrong, hairline)
			if t.plan.Invalid > 0 {
				nacosBadge(trf("%d invalid", t.plan.Invalid), danger, hairline)
			}
		})
		t.declareResults("", t.plan.Items)
	})
}

func (t *nacosTransfer) declareReport() {
	r := t.report
	text, tint := r.summary()
	ui.Column().FillWidth().Gap(8).Children(func() {
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			icon := lucide.CircleCheck
			if tint != successInk {
				icon = lucide.TriangleAlert
			}
			ui.Icon(icon).Size(16, 16).Shrink(0).Color(tint)
			ui.Wrap(text).FontSize(14).Weight(gfx.WeightMedium).Color(tint).Basis(0).Grow(1)
		})
		ui.Flow().FillWidth().Gap(8).Children(func() {
			nacosBadge(trf("%d written", r.written()), ink, hairline)
			for _, part := range []struct {
				count int
				text  string
				tint  gfx.Color
			}{{r.Created, "%d created", successInk}, {r.Overwritten, "%d overwritten", successInk}, {r.Skipped, "%d skipped", amberStrong}, {r.Failed, "%d failed", danger}} {
				if part.count > 0 {
					nacosBadge(trf(part.text, part.count), part.tint, hairline)
				}
			}
			if r.Cancelled {
				nacosBadge(tr("Cancelled"), amberStrong, hairline)
			}
		})
		if len(r.Items) > 0 {
			t.declareResults(trf("Configuration details (%d)", len(r.Items)), r.Items)
		}
	})
}

// declareResults lists what is going to happen to each configuration, or did.
func (t *nacosTransfer) declareResults(heading string, items []nacosPlanResult) {
	const line = 45
	t.lines.Passive = true
	ui.Column().FillWidth().Radius(6).Border(1, hairline).Clip().Children(func() {
		if heading != "" {
			ui.Row().FillWidth().PadX(12).PadY(8).Background(muted.WithAlpha(muted.Alpha * 0.3)).DrawOver(drawLowerEdge).Children(func() {
				ui.Text(heading).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
			})
		}
		ui.List(&t.lines, len(items), func(listed ui.ListRow) {
			item := &items[listed.Index]
			listed.Element.FillWidth().PadX(12).PadY(6).Gap(12).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
				ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
					ui.Text(item.DataID).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
					ui.Text(cmp.Or(item.Group, defaultNacosGroup) + " · " + publicNamespace(item.Namespace)).FontSize(12).LineHeight(16).Color(mutedInk).Ellipsis()
					if item.Message != "" {
						ui.Wrap(item.Message).FontSize(12).LineHeight(16).Color(danger).FillWidth().OverflowWrap(ui.OverflowWrapAnywhere)
					}
				})
				if item.Diff != nil && glyphButton("Config Content Compare", 28, lucide.GitCompareArrows, 16).Clicked() {
					ui.After(func() {
						diff := &t.page.diff
						diff.show(diffDialog{merges: t.mode == copyTransfer})
						diff.compare(t.page.workspace, item.Diff.Before, item.Diff.After)
					})
				}
				text, tint := statusLabel(item.Status)
				nacosBadge(text, tint, tint.WithAlpha(0.3)).Background(tint.WithAlpha(0.1))
			})
		}).FillWidth().Height(min(float32(len(items))*line, 208))
	})
}
