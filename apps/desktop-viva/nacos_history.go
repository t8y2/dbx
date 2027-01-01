package main

import (
	"fmt"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const nacosHistorySize = 20

// nacosHistory lists what a configuration was before (NacosConfigHistoryDialog.vue).
type nacosHistory struct {
	page    *nacosConsole
	open    bool
	of      nacosConfigKey
	at      int // the page of the list
	total   int
	items   []nacosVersion
	loading bool
	failure string
	loads   int
	list    readTable

	viewing *nacosVersion
	reading bool
	code    codeText
}

// reason is why there is no history, or "".
func (h *nacosHistory) reason() string {
	info := h.page.info
	if info == nil || info.Capabilities.History == nil || *info.Capabilities.History {
		return ""
	}
	switch info.Capabilities.HistoryReason {
	case "historyDisabled":
		return tr("Configuration history is disabled for this connection.")
	case "consoleUrlMissing":
		return tr("Configuration history needs an r-nacos console address.")
	case "consoleCredentialsMissing":
		return tr("Configuration history needs r-nacos console credentials.")
	}
	return tr("Configuration history is unavailable for this connection. Configure the r-nacos console URL and reconnect to enable it.")
}

func (h *nacosHistory) show() {
	h.list = readTable{least: 1040, height: 45, columns: []readColumn{
		{title: "Data ID"}, {title: "Group", width: 130}, {title: "Updated at", width: 150}, {title: "Application", width: 100}, {title: "Operation", width: 96}, {title: "Operator", width: 90}, {title: "Actions", width: 272, right: true},
	}}
	h.open, h.of, h.items, h.total, h.viewing = true, h.page.editor.before.nacosConfigKey, nil, 0, nil
	h.load(1)
}

func (h *nacosHistory) load(at int) {
	h.loads++
	load := h.loads
	h.loading, h.failure, h.at = true, "", at
	query := struct {
		nacosConfigKey
		Page int `json:"pageNo"`
		Size int `json:"pageSize"`
	}{h.of, at, nacosHistorySize}
	askNacos(h.page.workspace, "history", h.page.at.ConnectionID, query, func(found nacosPage[nacosVersion], err error) {
		if h.loads != load {
			return
		}
		if h.loading = false; err != nil {
			h.failed(err, func() { h.load(at) })
			return
		}
		h.items, h.total = found.Items, found.Total
		h.list.list.ScrollTo(0, ui.ListStart)
	})
}

func (h *nacosHistory) failed(err error, again func()) {
	h.page.failed(err, func(message string) { h.failure = message }, again)
}

// key names a version for the server. Some servers do not repeat the namespace in it.
func (h *nacosHistory) key(v nacosVersion) nacosVersionKey {
	key := v.key()
	key.Namespace = firstText(key.Namespace, h.page.at.Database)
	return key
}

// view shows the content of a version.
func (h *nacosHistory) view(v nacosVersion) {
	h.loads++
	load := h.loads
	h.viewing, h.reading, h.failure = &v, true, ""
	askNacos(h.page.workspace, "version", h.page.at.ConnectionID, h.key(v), func(config nacosConfig, err error) {
		if h.loads != load {
			return
		}
		if h.reading = false; err != nil {
			h.viewing = nil
			h.failed(err, func() { h.view(v) })
			return
		}
		config.DataID, config.Format = firstText(config.DataID, v.DataID), firstText(config.Format, v.Format)
		h.code.readOnly = true
		h.code.show(config.Content, firstText(config.format(), "text"))
	})
}

// compare lays a version beside what the configuration is now.
func (h *nacosHistory) compare(v nacosVersion) {
	p, w := h.page, h.page.workspace
	shown := diffDialog{title: "History Version Compare", before: "Current published content:", after: "History version content:"}
	if !p.readOnly() {
		shown.action, shown.destructive = "Rollback", true
		shown.proceed = func() {
			p.diff.open = false
			h.rollBack(v)
		}
	}
	p.diff.show(shown)
	compares, of, key := p.diff.compares, h.of, h.key(v)
	w.background.run(func() func() {
		now, err := callNacos[nacosConfig](w.core, "config", p.at.ConnectionID, of)
		var then nacosConfig
		if err == nil {
			then, err = callNacos[nacosConfig](w.core, "version", p.at.ConnectionID, key)
		}
		return func() {
			if p.diff.compares != compares {
				return
			}
			if err != nil {
				p.diff.open = false
				h.failed(err, func() { h.compare(v) })
				return
			}
			p.diff.compare(w, now.Content, then.Content)
		}
	})
}

func (h *nacosHistory) rollBack(v nacosVersion) {
	p := h.page
	key := h.key(v)
	details := key.lines()
	if v.Modified != "" {
		details += "\nhistoryTime=" + v.Modified
	}
	if v.Operator != "" {
		details += "\noperator=" + v.Operator
	}
	p.workspace.askNacosLoss(p.at, redisQuestion{
		title: "Rollback Nacos config", message: "This will roll the current config back to the selected history version.", details: details, action: "Rollback",
		proceed: func() { h.restore(key) },
	})
}

func (h *nacosHistory) restore(key nacosVersionKey) {
	p, of := h.page, h.of
	h.loading = true
	askNacos(p.workspace, "rollback", p.at.ConnectionID, key, func(_ done, err error) {
		if h.loading = false; err != nil {
			h.failed(err, func() { h.restore(key) })
			return
		}
		p.workspace.toast("Config rolled back")
		if p.editor.shows(of) {
			p.editor.open(of)
		}
		p.configs.load(p.configs.page)
		h.load(h.at)
	})
}

func (v *nacosVersion) operation() string {
	name := strings.ToLower(strings.TrimSpace(v.Operation))
	switch {
	case name == "":
		return "-"
	case slices.Contains([]string{"i", "insert", "create", "add"}, name):
		return tr("Create")
	case slices.Contains([]string{"u", "update", "modify", "publish"}, name):
		return tr("Update")
	case slices.Contains([]string{"d", "delete", "remove"}, name):
		return tr("Delete")
	case name == "rollback" || name == "recover":
		return tr("Rollback")
	}
	return v.Operation
}

func (h *nacosHistory) declare() {
	if !h.open {
		return
	}
	page := ui.PageBounds()
	refresh := false
	dismissed, closed := dialog{title: tr("Config history"), icon: &lucide.Clock3, calm: true, width: min(page.Width*0.96, 1280), height: min(page.Height*0.82, 760)}.declare(func() {
		ui.Column().Fill().Children(func() {
			h.declareKey(h.of)
			if h.failure != "" {
				ui.Wrap(h.failure).FontSize(12).Color(danger).FillWidth().PadY(8)
			}
			h.declareList()
		})
	}, func() {
		refresh = enabled(pageButton("Refresh", &lucide.RefreshCw, outlineButton).Height(32), !h.loading).Clicked()
		ui.Spacer()
		ui.Text(trf("%d total", h.total)).FontSize(12).Color(mutedInk)
		declarePages(h.at, pagesOf(h.total, nacosHistorySize), h.loading, h.load)
	})
	if refresh {
		ui.After(func() { h.load(h.at) })
	}
	h.declareVersion()
	if dismissed || closed {
		h.open = false
		h.loads++
	}
}

// declareKey names a configuration in a dialog about it.
func (h *nacosHistory) declareKey(key nacosConfigKey) {
	key = key.identity()
	ui.Flow().FillWidth().Shrink(0).Gap(12).PadBottom(12).Children(func() {
		for _, part := range [][2]string{{"namespace=", key.Namespace}, {"dataId=", key.DataID}, {"group=", key.Group}} {
			ui.Row().MaxWidthPercent(100).Children(func() {
				ui.Text(part[0]).FontSize(12).Mono().Color(mutedInk).Shrink(0)
				ui.Text(part[1]).FontSize(12).Mono().Color(ink).Ellipsis()
			})
		}
	})
}

func (h *nacosHistory) declareList() {
	h.list.declare("Config history", len(h.items), func(row, column int) {
		v := h.items[row]
		switch column {
		case 0:
			ui.Text(v.DataID).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis().EllipsisTooltip(true)
		case 4:
			nacosBadge(v.operation(), ink, hairline)
		case 6:
			h.declareActions(v)
		default:
			readCell([]string{1: firstText(v.Group, defaultNacosGroup), 2: shownAt(v.Modified), 3: firstText(v.Application, "-"), 5: firstText(v.Operator, "-")}[column])
		}
	}, func() {
		if h.loading {
			declareNotice(tr("Loading history..."), mutedInk, true)
			return
		}
		ui.Column().FillWidth().Basis(0).Grow(1).Gap(8).Center().Children(func() {
			ui.Row().Size(40, 40).Radius(6).Border(1, hairline).Center().Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() { ui.Icon(lucide.FileText).Size(16, 16).Color(mutedInk) })
			ui.Text(tr("No history versions")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
			ui.Text(tr("Refresh if this config was just published. Some Nacos versions may not expose history APIs.")).FontSize(12).Color(mutedInk)
		})
	})
}

func (h *nacosHistory) declareActions(v nacosVersion) {
	for _, action := range []struct {
		name string
		icon gfx.Icon
		tint gfx.Color
		on   bool
		act  func(nacosVersion)
	}{{"View", lucide.Eye, ink, true, h.view}, {"Compare", lucide.GitCompare, ink, true, h.compare}, {"Rollback", lucide.RotateCcw, danger, !h.page.readOnly(), h.rollBack}} {
		button := ui.ButtonBase(tr(action.name)).Height(28).PadX(8).Gap(4).Radius(6).Shrink(0).Items(ui.Center).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
		button.Children(func() {
			ui.Icon(action.icon).Size(14, 14).Color(action.tint)
			ui.Text(tr(action.name)).FontSize(13).Weight(gfx.WeightMedium).Color(action.tint)
		})
		if enabled(button, action.on && !h.loading).Clicked() {
			ui.After(func() { action.act(v) })
		}
	}
}

func (h *nacosHistory) declareVersion() {
	if h.viewing == nil {
		return
	}
	v, page := h.viewing, ui.PageBounds()
	cancelled := false
	dismissed, closed := dialog{title: tr("History detail"), width: min(page.Width*0.92, 1180), height: min(page.Height*0.88, 900)}.declare(func() {
		ui.Column().Fill().Children(func() {
			h.declareKey(h.key(*v).nacosConfigKey)
			ui.Text(fmt.Sprintf("%s=%s", tr("Updated at"), shownAt(v.Modified))).FontSize(12).Color(mutedInk).PadBottom(12)
			if h.reading {
				declareNotice(tr("Loading history..."), mutedInk, true)
				return
			}
			ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Radius(6).Border(1, hairline).Clip().Children(func() {
				h.code.declare(tr("History detail"))
			})
		})
	}, func() {
		ui.Spacer()
		cancelled = textButton(tr("Cancel"), outlineButton, nil).Clicked()
	})
	if cancelled || dismissed || closed {
		h.viewing = nil
		h.loads++
	}
}
