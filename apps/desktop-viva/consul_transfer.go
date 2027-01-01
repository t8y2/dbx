package main

import (
	"encoding/json"
	"errors"
	"os"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// consulOutcome is what will become of a key, or what became of it.
type consulOutcome struct {
	Key       string `json:"key"`
	Operation string `json:"operation"`
	Outcome   string `json:"outcome"`
	Reason    string `json:"reason"`
	Message   string `json:"message"`
	Batch     *int   `json:"batch"`
	Step      *int   `json:"opIndex"`
	Session   string `json:"session"`     // that holds a key that would be deleted
	Modified  string `json:"modifyIndex"` // of such a key
}

// consulReport is what became of many keys.
type consulReport struct {
	Items      []consulOutcome `json:"items"`
	Succeeded  int             `json:"succeeded"`
	Conflicted int             `json:"conflicted"`
	Skipped    int             `json:"skipped"`
	Failed     int             `json:"failed"`
	Atomic     bool            `json:"atomic"`
}

// batches is in how many steps the keys were changed. They are counted from 0.
func (r *consulReport) batches() (most int) {
	for i := range r.Items {
		if batch := r.Items[i].Batch; batch != nil {
			most = max(most, *batch+1)
		}
	}
	return most
}

func (r *consulReport) declareKind() {
	if r.Atomic {
		toneBadge(tr("Atomic transaction"), ink)
		return
	}
	toneBadge(trf("Non-atomic across %d batches", r.batches()), danger)
}

var consulOperations = map[string]string{
	"create": "Create", "update": "Update", "unchanged": "Unchanged", "skipped": "Skipped", "conflict": "Conflict", "locked": "Locked",
	"succeeded": "Succeeded", "conflicted": "Conflicted", "failed": "Failed",
}

func declareConsulOutcome(name string) {
	tint := mutedInk
	switch name {
	case "create", "succeeded":
		tint = successInk
	case "conflict", "locked", "failed", "conflicted":
		tint = danger
	}
	toneBadge(firstText(tr(consulOperations[name]), name), tint)
}

// consulTransfer brings keys of a file or of another connection to one (the web client calls
// the second migration).
type consulTransfer struct {
	open     bool
	migrates bool
	bundle   json.RawMessage
	count    int
	from     consulScope // what the keys are of
	target   string      // a connection
	prefix   consulPrefix
	policy   string
	preview  *consulPlan
	report   *consulReport
	busy     bool
	applying bool
	failure  string
	round    int
}

type consulPlan struct {
	ID        string          `json:"previewId"`
	Rows      []consulOutcome `json:"rows"`
	Applies   bool            `json:"canApply"`
	Creates   int             `json:"creates"`
	Updates   int             `json:"updates"`
	Unchanged int             `json:"unchanged"`
	Skipped   int             `json:"skipped"`
	Conflicts int             `json:"conflicts"`
}

var consulPolicies = words{{"abort", "Abort on conflict"}, {"skip", "Skip conflicts"}, {"cas", "Use CAS"}}

// targets are the connections the keys can go to.
func (t *consulTransfer) targets(k *consulKeys) options {
	all := options{}
	for i := range k.page.workspace.connections {
		c := &k.page.workspace.connections[i]
		if c.DatabaseType == "consul" && (!t.migrates || c.ID != k.id()) {
			all = append(all, struct{ value, name string }{c.ID, c.Name})
		}
	}
	return all
}

func (t *consulTransfer) begin(k *consulKeys) {
	*t = consulTransfer{open: true, migrates: true, policy: "abort", round: t.round + 1}
	t.prefix.begin(k, "Leave empty for all accessible keys", "")
	if targets := t.targets(k); len(targets) > 0 {
		t.target = targets[0].value
	}
}

// load reads a file that was exported.
func (t *consulTransfer) load(k *consulKeys) {
	w := k.page.workspace
	path, ok := w.picked(app.OpenFiles(app.OpenFileOptions{Filters: []app.FileFilter{{Name: "DBX Consul KV Bundle", Pattern: "*.json"}}}))
	if !ok {
		return
	}
	w.background.run(func() func() {
		data, err := os.ReadFile(path)
		return func() {
			next := consulTransfer{open: true, target: k.id(), policy: "abort", round: t.round + 1}
			if err == nil {
				err = next.take(data)
			}
			if err != nil {
				w.toaster.Show(err.Error(), "", ui.ToastError)
				return
			}
			*t = next
			t.look(k)
		}
	})
}

func (t *consulTransfer) take(data []byte) error {
	var bundle struct {
		Format  string      `json:"format"`
		Version int         `json:"version"`
		Entries *[]struct{} `json:"entries"`
		Source  consulScope `json:"source"`
	}
	if err := json.Unmarshal(data, &bundle); err != nil || bundle.Format != consulServer.file || bundle.Version != 1 || bundle.Entries == nil {
		return errors.New(tr("This file is not a valid DBX Consul KV bundle"))
	}
	t.bundle, t.count, t.from = data, len(*bundle.Entries), bundle.Source
	return nil
}

// look asks what would happen, for keys of another connection once these were read.
func (t *consulTransfer) look(k *consulKeys) {
	w, from, to := k.page.workspace, k.id(), t.target
	if to == "" {
		return
	}
	t.round++
	round, bundle, policy, prefix := t.round, t.bundle, t.policy, t.prefix.text
	t.busy, t.preview, t.report, t.failure = true, nil, nil, ""
	path := ""
	if t.migrates {
		path = prefix()
	}
	migrates := t.migrates
	w.background.run(func() func() {
		var err error
		if migrates {
			bundle, err = callConsul[json.RawMessage](w.core, "export", from, map[string]any{"path": path, "kind": "prefix"})
		}
		var plan consulPlan
		if err == nil {
			plan, err = callConsul[consulPlan](w.core, "importPreview", to, map[string]any{"bundle": bundle, "policy": policy})
		}
		return func() {
			if t.round != round {
				return
			}
			if t.busy = false; len(bundle) > 0 {
				_ = t.take(bundle)
			}
			if err != nil {
				t.failure = err.Error()
				return
			}
			t.preview = &plan
		}
	})
}

func (t *consulTransfer) apply(k *consulKeys) {
	w, to := k.page.workspace, t.target
	w.guardConsul(to, tr("Import Consul KV bundle")+"\n"+trf("Create %d", t.preview.Creates)+"\n"+trf("Update %d", t.preview.Updates), func() {
		t.applying, t.failure = true, ""
		askConsul(w, "import", to, map[string]any{"bundle": t.bundle, "policy": t.policy, "previewId": t.preview.ID}, func(report consulReport, err error) {
			if t.applying = false; err != nil {
				t.failure = err.Error()
				return
			}
			t.report = &report
			w.toaster.Show(trf("Imported %d keys", report.Succeeded), "", ui.ToastSuccess)
			if to == k.id() {
				k.page.read(nil)
			}
		})
	})
}

func (t *consulTransfer) declare(k *consulKeys) {
	if !t.open {
		return
	}
	ui.Key("consul transfer")
	w := k.page.workspace
	title := "Import Consul KV bundle"
	if t.migrates {
		title = "Migrate Consul KV"
	}
	readOnly := t.target != "" && w.readOnlyNow(t.target)
	cancel := false
	dismissed, closed := dialog{title: tr(title), width: 1024, height: 660, stays: true}.declare(func() {
		ui.Row().FillWidth().Shrink(0).Gap(12).Items(ui.Start).Children(func() {
			part := func(name string, field func()) {
				ui.Key(name)
				ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(8).Children(func() {
					ui.Text(tr(name)).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
					field()
				})
			}
			if t.migrates {
				part("Source prefix", func() {
					before := t.prefix.text()
					ui.Row().FillWidth().Height(32).Items(ui.Center).Children(func() { t.prefix.field.declare(w, t.busy || t.applying) })
					if t.prefix.text() != before {
						t.preview, t.report = nil, nil
					}
				})
			}
			part("Target connection", func() {
				to, box := choose("Target connection", t.target, t.targets(k))
				if box.FillWidth().Placeholder(tr("Select a target connection")); to != t.target {
					t.target = to
					ui.After(func() { t.changed(k) })
				}
			})
			part("Conflict policy", func() {
				policy, box := choose("Conflict policy", t.policy, consulPolicies.options())
				if box.FillWidth(); policy != t.policy {
					t.policy = policy
					ui.After(func() { t.changed(k) })
				}
			})
		})
		if t.bundle != nil {
			ui.Text(trf("%d keys · Datacenter %s · Namespace %s · Partition %s", t.count, orDash(t.from.Datacenter), orDash(t.from.Namespace), orDash(t.from.Partition))).FontSize(12).Color(mutedInk).MarginTop(12)
		}
		if t.migrates {
			caution("DBX reads from the source and writes to the target. This is not native Consul cross-Datacenter replication.")
		}
		if readOnly {
			caution("The target connection is read-only.")
		}
		if t.failure != "" {
			ui.Wrap(t.failure).FontSize(14).Color(danger).FillWidth().MarginTop(8)
		}
		ui.Flow().FillWidth().MarginY(12).Gap(8).Children(func() {
			if plan := t.preview; plan != nil {
				toneBadge(trf("Create %d", plan.Creates), ink)
				toneBadge(trf("Update %d", plan.Updates), ink)
				toneBadge(trf("Unchanged %d", plan.Unchanged), mutedInk)
				toneBadge(trf("Skipped %d", plan.Skipped), mutedInk)
				tint := mutedInk
				if plan.Conflicts > 0 {
					tint = danger
				}
				toneBadge(trf("Conflicts %d", plan.Conflicts), tint)
			}
			if r := t.report; r != nil {
				r.declareKind()
				toneBadge(trf("Succeeded %d · Conflicted %d · Skipped %d · Failed %d", r.Succeeded, r.Conflicted, r.Skipped, r.Failed), mutedInk)
			}
		})
		var rows []consulOutcome
		if t.report != nil {
			rows = t.report.Items
		} else if t.preview != nil {
			rows = t.preview.Rows
		}
		declareConsulRows(rows, t.busy)
	}, func() {
		ui.Spacer()
		cancel = textButton("Close", outlineButton, nil).Clicked()
		switch {
		case t.preview == nil:
			if enabled(textButton("Load preview", outlineButton, nil), !t.busy && t.target != "").Clicked() {
				ui.After(func() { t.look(k) })
			}
		case t.report == nil:
			if enabled(textButton("Apply", primaryButton, nil), !t.applying && !readOnly && t.preview.Applies).Clicked() {
				ui.After(func() { t.apply(k) })
			}
		}
	})
	if (cancel || dismissed || closed) && !t.applying {
		t.open = false
		t.round++
	}
}

// changed forgets what would happen. For a file that is asked again at once.
func (t *consulTransfer) changed(k *consulKeys) {
	t.preview, t.report = nil, nil
	if !t.migrates {
		t.look(k)
	}
}

// declareConsulRows lists keys with what becomes of them.
func declareConsulRows(rows []consulOutcome, loading bool) {
	ui.Scroll().Lazy().FillWidth().Basis(0).Grow(1).MinHeight(0).Border(1, hairline).Children(func() {
		for i := range rows {
			row := &rows[i]
			ui.KeyInt(i)
			line := ui.Row().FillWidth().Shrink(0).PadX(12).PadY(8).Gap(12).Items(ui.Center).DrawOver(drawLowerEdge)
			if row.Session != "" {
				line.Background(danger.WithAlpha(0.05))
			}
			line.Children(func() {
				ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
					ui.Row().FillWidth().Gap(8).Items(ui.Center).MinWidth(0).Children(func() {
						ui.Text(row.Key).FontSize(12).Mono().Color(ink).Ellipsis().MinWidth(0)
						if row.Session != "" {
							toneBadge(tr("Locked"), danger)
						}
					})
					if row.Session != "" {
						ui.Text(trf("Session %s", row.Session)).FontSize(12).Mono().Color(mutedInk).Ellipsis()
					}
					if row.Batch != nil {
						step := "-"
						if row.Step != nil {
							step = factText(row.Step)
						}
						ui.Text(trf("Batch %d · OpIndex %s", *row.Batch+1, step)).FontSize(12).Color(mutedInk)
					}
					if about := strings.TrimSpace(firstText(row.Message, row.Reason)); about != "" {
						ui.Wrap(about).FontSize(12).Color(mutedInk).FillWidth()
					}
				})
				if name := firstText(row.Outcome, row.Operation); name != "" {
					declareConsulOutcome(name)
				} else {
					ui.Text(row.Modified).FontSize(12).Mono().Color(mutedInk)
				}
			})
		}
		if loading {
			ui.Row().FillWidth().Height(96).Gap(8).Center().Children(func() {
				ui.Spinner().Size(16, 16)
				ui.Text(tr("Loading preview...")).FontSize(14).Color(mutedInk)
			})
		}
	})
}

// consulRemoval deletes all keys below a prefix that were shown before.
type consulRemoval struct {
	open    bool
	prefix  consulPrefix
	plan    *consulRemovalPlan
	report  *consulReport
	busy    bool
	deletes bool
	failure string
	round   int
}

type consulRemovalPlan struct {
	Prefix   string          `json:"prefix"`
	Keys     []consulOutcome `json:"candidates"`
	Filtered bool            `json:"filteredByAcls"`
	Applies  bool            `json:"canExecute"`
	Locked   int             `json:"locked"`
}

func (r *consulRemoval) begin(k *consulKeys, prefix string) {
	*r = consulRemoval{open: true, round: r.round + 1}
	r.prefix.begin(k, "Prefix to delete", prefix)
}

func (r *consulRemoval) look(k *consulKeys) {
	prefix := r.prefix.text()
	if prefix == "" || r.plan != nil {
		return
	}
	r.round++
	round := r.round
	r.busy, r.report, r.failure = true, nil, ""
	askConsul(k.page.workspace, "deletePrefixPreview", k.id(), prefix, func(plan consulRemovalPlan, err error) {
		if r.round != round {
			return
		}
		if r.busy = false; err != nil {
			r.failure = err.Error()
			return
		}
		r.plan = &plan
	})
}

func (r *consulRemoval) run(k *consulKeys) {
	w, plan := k.page.workspace, r.plan
	about := tr("Delete Consul KV prefix") + "\n" + plan.Prefix + "\n" + trf("Candidates %d", len(plan.Keys))
	w.guardConsul(k.id(), about, func() {
		expected := make([]map[string]any, len(plan.Keys))
		for i := range plan.Keys {
			expected[i] = map[string]any{"key": plan.Keys[i].Key, "modifyIndex": plan.Keys[i].Modified, "session": nil}
		}
		r.deletes, r.failure = true, ""
		askConsul(w, "deletePrefix", k.id(), map[string]any{"prefix": plan.Prefix, "expected": expected}, func(report consulReport, err error) {
			if r.deletes = false; err != nil {
				r.failure, r.plan = err.Error(), nil
				return
			}
			r.report = &report
			w.toaster.Show(trf("Deleted %d keys", report.Succeeded), "", ui.ToastSuccess)
			k.page.choose(nil)
			k.page.read(nil)
		})
	})
}

func (r *consulRemoval) declare(k *consulKeys) {
	if !r.open {
		return
	}
	ui.Key("consul removal")
	cancel := false
	dismissed, closed := dialog{title: tr("Delete Consul KV prefix"), width: 768, height: 600, stays: true, fills: true}.declare(func() {
		ui.Row().FillWidth().Shrink(0).Gap(8).Items(ui.Center).Children(func() {
			asked := r.prefix.field.declare(k.page.workspace, r.plan != nil || r.busy)
			if enabled(textButton("Preview", outlineButton, nil), !r.busy && r.plan == nil && r.prefix.text() != "").Clicked() || asked {
				ui.After(func() { r.look(k) })
			}
		})
		caution("This operation deletes every visible key under the prefix. Review the preview before confirming.")
		if r.failure != "" {
			ui.Wrap(r.failure).FontSize(14).Color(danger).FillWidth().MarginTop(8)
		}
		ui.Flow().FillWidth().MarginY(12).Gap(8).Children(func() {
			if plan := r.plan; plan != nil {
				toneBadge(trf("Candidates %d", len(plan.Keys)), ink)
				tint, access, seen := mutedInk, mutedInk, tr("complete")
				if plan.Locked > 0 {
					tint = danger
				}
				if plan.Filtered {
					access, seen = danger, tr("filtered")
				}
				toneBadge(trf("Locked %d", plan.Locked), tint)
				toneBadge("ACL "+seen, access)
			}
			if report := r.report; report != nil {
				report.declareKind()
				toneBadge(trf("Succeeded %d · Conflicted %d · Failed %d", report.Succeeded, report.Conflicted, report.Failed), mutedInk)
			}
		})
		var rows []consulOutcome
		if r.report != nil {
			rows = r.report.Items
		} else if r.plan != nil {
			rows = r.plan.Keys
		}
		declareConsulRows(rows, r.busy)
	}, func() {
		ui.Spacer()
		cancel = textButton("Close", outlineButton, nil).Clicked()
		if r.plan != nil && r.report == nil && enabled(textButton("Delete confirmed keys", dangerButton, nil), !r.deletes && r.plan.Applies).Clicked() {
			ui.After(func() { r.run(k) })
		}
	})
	if (cancel || dismissed || closed) && !r.deletes {
		r.open = false
		r.round++
	}
}
