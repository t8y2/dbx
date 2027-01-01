package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// clearableField is a search field with a button that empties it. It reports whether to
// search now.
func clearableField(field *ui.Field, name string, focus *bool) bool {
	box := ui.TextField(field, tr(name), tr(name)).Basis(0).Grow(1).MinWidth(0).Height(32)
	cleared := false
	if field.Text() != "" {
		box.Action(lucide.X, tr("Clear"))
		if cleared = box.ActionClicked(); cleared {
			field.SetText("")
		}
	}
	if focus != nil && *focus {
		*focus = false
		box.RequestFocus()
	}
	return box.Submitted() || cleared
}

func (s *nacosServices) declareList() {
	p, can := s.console, s.can()
	ui.Row().FillWidth().Height(49).Shrink(0).PadX(8).PadBottom(1).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		byName, byGroup := clearableField(&s.name, "Service", &s.seeking), clearableField(&s.group, "All groups", nil)
		add := enabled(pageButton("Service", &lucide.Plus, outlineButton).Height(32), !p.readOnly() && can.Create.Supported)
		if !can.Create.Supported {
			add.Tooltip(can.Create.why())
		}
		if add.Clicked() {
			ui.After(s.create)
		}
		if enabled(pageButton("Load", &lucide.RefreshCw, outlineButton).Height(32), !s.loading).Clicked() || byName || byGroup {
			ui.After(func() { s.load(1) })
		}
	})
	if s.failure != "" {
		nacosFailure(s.failure)
	}
	switch {
	case len(s.items) == 0 && s.loading:
		declareNotice(tr("Loading..."), mutedInk, true)
	case len(s.items) == 0:
		declareNotice(tr("No services"), mutedInk, false)
	default:
		s.list.Label = func(i int) string { return s.items[i].Name }
		ui.List(&s.list, len(s.items), func(listed ui.ListRow) { s.declareItem(listed.Element, s.items[listed.Index]) }).Label(tr("Services")).FillWidth().Basis(0).Grow(1)
	}
	ui.Row().FillWidth().Height(45).Shrink(0).PadX(12).PadTop(1).Gap(8).Items(ui.Center).DrawOver(drawUpperEdge).Children(func() {
		ui.Text(trf("%d total", s.total)).FontSize(12).Color(mutedInk).Ellipsis().Basis(0).Grow(1)
		declarePages(s.page, pagesOf(s.total, nacosServicePage), s.loading, s.load)
	})
}

// nacosFailure is a line above a list that tells why it is not up to date.
func nacosFailure(text string) {
	ui.Row().FillWidth().Shrink(0).PadX(12).PadY(8).DrawOver(drawLowerEdge).Children(func() {
		ui.Wrap(text).FontSize(12).LineHeight(16).Color(danger).FillWidth()
	})
}

func (s *nacosServices) declareItem(row ui.Box, service nacosService) {
	row.FillWidth().PadX(12).PadY(8).Hover(ui.Look{}.Background(accent.WithAlpha(accent.Alpha * 0.6))).DrawOver(drawLowerEdge)
	if s.chosen != nil && s.chosen.key() == service.key() {
		row.Background(accent)
	}
	row.Children(func() {
		ui.Column().FillWidth().Gap(4).Children(func() {
			ui.Text(service.Name).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			ui.Flow().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.Icon(lucide.Server).Size(14, 14).Shrink(0).Color(mutedInk)
				fact := func(text string) { ui.Text(text).FontSize(12).Color(mutedInk).Ellipsis() }
				fact(firstText(service.Group, s.group.Text()))
				if text, tint := service.health(); text != "" {
					nacosBadge(text, tint, tint.WithAlpha(0.5))
				} else {
					if service.Count != nil {
						fact("· " + trf("%d instances", *service.Count))
					}
					if service.Healthy != nil {
						fact("· " + tr("Healthy") + " " + strconv.Itoa(*service.Healthy))
					}
				}
				if service.Clusters != nil {
					fact("· " + tr("Cluster") + " " + strconv.Itoa(*service.Clusters))
				}
				if service.Trigger == "true" {
					nacosBadge(tr("Protection mode triggered"), amberStrong, amber500)
				}
			})
		})
	})
	if row.Clicked() {
		ui.After(func() { s.choose(service) })
	}
}

// health says how many instances are healthy, or "" when the server does not tell both
// numbers.
func (s *nacosService) health() (string, gfx.Color) {
	if s.Count == nil || s.Healthy == nil || *s.Healthy < 0 || *s.Healthy > *s.Count {
		return "", gfx.Color{}
	}
	switch healthy, total := *s.Healthy, *s.Count; {
	case total == 0:
		return tr("No instances"), mutedInk
	case healthy == total:
		return trf("All healthy · %d/%d", healthy, total), successInk
	case healthy == 0:
		return trf("No healthy instances · %d/%d", healthy, total), danger
	default:
		return trf("Partially healthy · %d/%d", healthy, total), amberStrong
	}
}

// declareDetail is the chosen service with its instances.
func (s *nacosServices) declareDetail() {
	ui.Column().Fill().Draw(func(d *ui.DrawContext) {
		if s.room != d.Rect.Width {
			s.room = d.Rect.Width
			d.Canvas.RequestFrame()
		}
	}).Children(func() {
		s.declareHeading()
		if s.chosen != nil {
			s.declareTools()
		}
		if notice := s.writeNotice(); notice != "" {
			ui.Row().FillWidth().Shrink(0).PadX(12).PadY(8).Background(muted.WithAlpha(muted.Alpha * 0.4)).DrawOver(drawLowerEdge).Children(func() {
				ui.Wrap(notice).FontSize(12).Color(mutedInk).FillWidth()
			})
		}
		if s.chosen == nil {
			if s.trouble != "" {
				nacosFailure(s.trouble)
			}
			declareNotice(tr("Select a service"), mutedInk, false)
			return
		}
		if s.protected() {
			ui.Row().FillWidth().Shrink(0).PadX(12).PadY(8).Background(amber500.WithAlpha(0.08)).DrawOver(drawLowerEdge).Children(func() {
				ui.Wrap(tr("Protection mode is triggered because the healthy-instance ratio is below the configured threshold. Nacos may still return unhealthy instances instead of an empty list.")).FontSize(12).LineHeight(16).Color(amberStrong).FillWidth()
			})
		}
		s.declareFacts()
		if s.trouble != "" {
			nacosFailure(s.trouble)
		}
		s.declareInstances()
	})
}

func (s *nacosServices) declareHeading() {
	ui.Row().FillWidth().MinHeight(64).Shrink(0).PadX(16).PadY(12).Gap(12).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		name := tr("Instances")
		if s.chosen != nil {
			name = s.chosen.Name
		}
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
			ui.Text(name).FontSize(16).LineHeight(20).Weight(gfx.WeightSemibold).Color(ink).Ellipsis()
			if s.chosen == nil {
				return
			}
			ui.Flow().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.Text(s.chosen.key().group).FontSize(12).Color(mutedInk)
				ui.Text("· " + trf("%d loaded instances", len(s.instances))).FontSize(12).Color(mutedInk)
				if s.protected() {
					nacosBadge(tr("Protection mode triggered"), amberStrong, amber500)
				}
			})
		})
		if enabled(pageButton("Refresh", &lucide.RefreshCw, outlineButton).Height(32), s.chosen != nil && !s.listing && !s.reading).Clicked() {
			ui.After(s.refresh)
		}
	})
}

// quietButton is a small button without an edge.
func (s *nacosServices) quiet(label string, tint gfx.Color, capability nacosCapability) ui.Box {
	button := ui.ButtonBase(tr(label)).Height(28).PadX(10).Radius(6).Shrink(0).Items(ui.Center).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	button.Children(func() { ui.Text(tr(label)).FontSize(13).Weight(gfx.WeightMedium).Color(tint) })
	if !capability.Supported {
		button.Tooltip(capability.why())
	}
	return enabled(button, capability.Supported && !s.console.readOnly())
}

func (s *nacosServices) declareTools() {
	can := s.can()
	ui.Flow().FillWidth().Shrink(0).PadX(16).PadY(8).Gap(12).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.3)).DrawOver(drawLowerEdge).Children(func() {
		ui.Row().Gap(4).Items(ui.Center).Children(func() {
			applied := ui.TextField(&s.cluster, tr("Filter instance cluster"), tr("Filter instance cluster")).Width(160).Height(32).Submitted()
			if enabled(pageButton("Filter", nil, outlineButton).Height(32), !s.listing).Clicked() || applied {
				s.filter = s.cluster
				ui.Canvas().RequestFrame()
			}
			if s.cluster != "" && s.quiet("Clear", ink, nacosCapability{Supported: true}).Clicked() {
				s.cluster, s.filter = "", ""
				ui.Canvas().RequestFrame()
			}
		})
		group := func(label string, buttons func()) {
			ui.Row().Gap(4).Pad(4).Radius(6).Border(1, hairline).Background(paper).Items(ui.Center).Children(func() {
				ui.Text(tr(label)).FontSize(12).Color(mutedInk).PadX(4)
				buttons()
			})
		}
		group("Service settings", func() {
			if s.quiet("Edit", ink, can.Update).Clicked() {
				ui.After(s.edit)
			}
			if s.quiet("Delete", danger, can.Delete).Clicked() {
				ui.After(func() { s.remove(*s.chosen) })
			}
		})
		if can.Register.Supported {
			group("Instances", func() {
				if enabled(pageButton("Register instance", nil, primaryButton), !s.console.readOnly()).Clicked() {
					ui.After(s.register)
				}
			})
		}
	})
}

// inColumns lays cells beside each other, and below each other where there is no room.
func inColumns(columns, count int, cell func(i int)) ui.Box {
	return ui.Column().FillWidth().Gap(8).Children(func() {
		for at := 0; at < count; at += columns {
			ui.KeyInt(at)
			ui.Row().FillWidth().Gap(8).Children(func() {
				for i := at; i < at+columns; i++ {
					ui.KeyInt(i)
					ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
						if i < count {
							cell(i)
						}
					})
				}
			})
		}
	})
}

func (s *nacosServices) declareFacts() {
	columns, halves := 2, 1
	if s.room >= 620 {
		columns, halves = 4, 2
	}
	threshold := "-"
	if s.detail != nil && s.detail.Threshold != nil {
		threshold = shortNumber(*s.detail.Threshold)
	}
	total, healthy, clusters := s.counts()
	ui.Column().FillWidth().Shrink(0).PadX(12).PadY(8).Gap(8).DrawOver(drawLowerEdge).Children(func() {
		label := "Expand"
		if s.expanded {
			label = "Collapse"
		}
		heading := ui.ButtonBase(tr("Service details")).FillWidth().Height(18).Items(ui.Center).Radius(3).Focus(focusLook())
		heading.Children(func() {
			ui.Text(tr("Service details")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
			ui.Spacer()
			ui.Text(tr(label)).FontSize(12).Color(mutedInk)
		})
		if heading.Clicked() {
			s.expanded = !s.expanded
			ui.Canvas().RequestFrame()
		}
		facts := []struct{ name, value string }{{"Instances", strconv.Itoa(total)}, {"Healthy instances", strconv.Itoa(healthy)}, {"Clusters", strconv.Itoa(clusters)}, {"Protection threshold", threshold}}
		inColumns(columns, len(facts), func(i int) {
			ui.Column().FillWidth().PadX(8).PadY(6).Gap(2).Radius(4).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
				ui.Text(tr(facts[i].name)).FontSize(12).LineHeight(16).Color(mutedInk).Ellipsis()
				ui.Text(facts[i].value).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink)
			})
		})
		if s.expanded {
			s.declareDetails(halves)
		}
		if s.reading {
			ui.Text(tr("Loading service details…")).FontSize(12).Color(mutedInk)
		}
		if s.problem != "" {
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.Wrap(s.problem).FontSize(12).Color(danger).Basis(0).Grow(1)
				if pageButton("Refresh details", nil, outlineButton).Clicked() {
					ui.After(s.readDetail)
				}
			})
		}
	})
}

func (s *nacosServices) declareDetails(columns int) {
	var detail nacosServiceDetail
	if s.detail != nil {
		detail = *s.detail
	}
	lifetime := ""
	if isTrue(detail.Ephemeral) {
		lifetime = tr("Ephemeral service")
	} else if isFalse(detail.Ephemeral) {
		lifetime = tr("Persistent")
	}
	blocks := []struct {
		name, note string
		object     json.RawMessage
	}{{"Metadata", trf("%d items", len(pairsOf(detail.Metadata))), detail.Metadata}, {"Selector", lifetime, detail.Selector}}
	inColumns(columns, len(blocks), func(i int) {
		ui.Column().FillWidth().Pad(8).Gap(4).Radius(4).Border(1, hairline).Children(func() {
			ui.Row().FillWidth().Children(func() {
				ui.Text(tr(blocks[i].name)).FontSize(12).Color(mutedInk)
				ui.Spacer()
				ui.Text(blocks[i].note).FontSize(12).Color(mutedInk)
			})
			objectBlock(objectLines(blocks[i].object), 112)
		})
	})
}

// objectBlock is a small text that scrolls when it is higher than most.
func objectBlock(text string, most float32) {
	ui.Scroll().FillWidth().MaxHeight(most).Radius(4).Background(muted).Children(func() {
		ui.Wrap(text).FontSize(11).LineHeight(16).Mono().Color(ink).FillWidth().Pad(8).OverflowWrap(ui.OverflowWrapAnywhere)
	})
}

// pairsOf are the entries of an object in JSON, in the order it has them. A value that is
// no text is JSON.
func pairsOf(object json.RawMessage) (pairs [][2]string) {
	decoder := json.NewDecoder(strings.NewReader(string(object)))
	if token, err := decoder.Token(); err != nil || token != json.Delim('{') {
		return nil
	}
	for decoder.More() {
		name, err := decoder.Token()
		var value json.RawMessage
		if err != nil || decoder.Decode(&value) != nil {
			return pairs
		}
		text := string(value)
		var plain string
		if json.Unmarshal(value, &plain) == nil && text != "null" {
			text = plain
		}
		pairs = append(pairs, [2]string{fmt.Sprint(name), text})
	}
	return pairs
}

func (s *nacosServices) declareInstances() {
	shown := shownInstances(s.instances, s.filter)
	if len(shown) == 0 {
		if s.listing {
			declareNotice(tr("Loading..."), mutedInk, true)
		} else {
			declareNotice(tr("No instances"), mutedInk, false)
		}
		return
	}
	ui.Scroll().FillWidth().Basis(0).Grow(1).MinHeight(0).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		ui.Column().FillWidth().Pad(12).Gap(8).Children(func() {
			for _, i := range shown {
				key := i.key()
				ui.Key(fmt.Sprint(key))
				s.declareInstance(i, key)
			}
		})
	})
}

func (s *nacosServices) declareInstance(i nacosInstance, key instanceKey) {
	card := ui.Column()
	if s.room >= 720 {
		card = ui.Row()
	}
	card.FillWidth().Shrink(0).Pad(12).Gap(12).Radius(8).Border(1, hairline).Background(paper).Children(func() {
		about := ui.Column().Gap(12).MinWidth(0)
		if s.room >= 720 {
			about.Basis(0).Grow(1)
		} else {
			about.FillWidth()
		}
		about.Children(func() {
			ui.Flow().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.Text(i.IP + ":" + strconv.Itoa(i.Port)).FontSize(14).Mono().Weight(gfx.WeightMedium).Color(ink)
				nacosBadge(i.cluster(), ink, hairline)
				if isFalse(i.Healthy) {
					nacosBadge(tr("Unhealthy"), danger, danger.WithAlpha(0.5))
				} else {
					nacosBadge(tr("Healthy"), successInk, successInk.WithAlpha(0.5))
				}
				if isFalse(i.Enabled) {
					nacosBadge(tr("Offline"), mutedInk, mutedInk.WithAlpha(0.5))
				} else {
					nacosBadge(tr("Online"), ink, muted).Background(muted)
				}
				if i.Ephemeral != nil {
					nacosBadge(tr(map[bool]string{true: "Ephemeral", false: "Persistent"}[*i.Ephemeral]), ink, hairline)
				}
			})
			details := ui.Column().Gap(12)
			if s.room >= 620 {
				details = ui.Row().Gap(20)
			}
			details.FillWidth().Children(func() {
				s.declareWeight(i, key)
				s.declareMetadata(i, key)
			})
		})
		s.declareActions(i, key)
	})
}

func (s *nacosServices) declareWeight(i nacosInstance, key instanceKey) {
	free := !s.console.readOnly() && s.can().Instance.Supported && !s.busy[key]
	ui.Row().Gap(4).Items(ui.End).Shrink(0).Children(func() {
		ui.Column().Gap(4).Children(func() {
			ui.Text(tr("Weight")).FontSize(12).Color(mutedInk)
			text, typed := s.weights[key]
			if !typed {
				text = shortNumber(i.weight())
			}
			before := text
			ui.TextField(&text, tr("Weight"), "").Width(96).Height(28).FontSize(12).Disabled(!free)
			if text != before {
				s.weights[key] = text
			}
		})
		weight, ok := weightIn(s.weights[key])
		_, typed := s.weights[key]
		if !typed || ok && weight == i.weight() {
			return
		}
		if enabled(pageButton("Save", nil, primaryButton), free).Clicked() {
			ui.After(func() {
				if !ok {
					s.trouble = tr("Weight must be a finite number greater than or equal to 0.")
					return
				}
				s.change(i, nacosInstancePatch{Weight: &weight})
			})
		}
		if s.quiet("Restore", ink, nacosCapability{Supported: true}).Clicked() {
			delete(s.weights, key)
			ui.Canvas().RequestFrame()
		}
	})
}

func (s *nacosServices) declareMetadata(i nacosInstance, key instanceKey) {
	pairs := pairsOf(i.Metadata)
	if len(pairs) == 0 {
		ui.Text(tr("No metadata")).FontSize(12).Color(mutedInk)
		return
	}
	ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
		ui.Row().Gap(4).Items(ui.Center).Children(func() {
			label := tr("Metadata") + " (" + trf("%d items", len(pairs)) + ")"
			icon := lucide.ChevronRight
			if s.unfolded[key] {
				icon = lucide.ChevronDown
			}
			fold := ui.ButtonBase(label).Height(24).Gap(4).Radius(4).Items(ui.Center).Focus(focusLook())
			fold.Children(func() {
				ui.Icon(icon).Size(12, 12).Color(mutedInk)
				ui.Text(label).FontSize(12).Color(mutedInk)
			})
			if fold.Clicked() {
				s.unfolded[key] = !s.unfolded[key]
				ui.Canvas().RequestFrame()
			}
			table := ui.ButtonBase(tr("View table")).Height(24).PadX(6).Gap(4).Radius(4).Items(ui.Center).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
			table.Children(func() {
				ui.Icon(lucide.Columns3).Size(14, 14).Color(mutedInk)
				ui.Text(tr("View table")).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
			})
			if table.Clicked() {
				ui.After(func() { s.facts = &i })
			}
		})
		if s.unfolded[key] {
			objectBlock(objectLines(i.Metadata), 128)
		}
	})
}

func (s *nacosServices) declareActions(i nacosInstance, key instanceKey) {
	can, readOnly := s.can(), s.console.readOnly()
	free := !readOnly && !s.busy[key]
	actions := ui.Flow().Gap(8).Items(ui.Center)
	if s.room >= 720 {
		actions.Shrink(0)
	}
	actions.Children(func() {
		act := func(label string, tint gfx.Color, on bool) ui.Box {
			button := ui.ButtonBase(tr(label)).Height(28).PadX(10).Radius(6).Shrink(0).Items(ui.Center).Border(1, hairline).Background(raised).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
			button.Children(func() { ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(tint) })
			return enabled(button, on)
		}
		if act("Edit", ink, free && can.Instance.Supported).Clicked() {
			ui.After(func() { s.editInstance(i) })
		}
		// A server that tells nothing counts as offline for the button, as in the web client.
		online := !isTrue(i.Enabled)
		label, tint := "Offline", danger
		if isFalse(i.Enabled) {
			label, tint = "Online", successInk
		}
		if act(label, tint, free && can.Instance.Supported).Clicked() {
			ui.After(func() { s.change(i, nacosInstancePatch{Enabled: &online}) })
		}
		if can.health().Supported {
			healthy := !isTrue(i.Healthy)
			label := "Unhealthy"
			if isFalse(i.Healthy) {
				label = "Healthy"
			}
			if act(label, ink, free).Clicked() {
				ui.After(func() { s.change(i, nacosInstancePatch{Healthy: &healthy}) })
			}
		}
		if can.Deregister.Supported && act("Deregister", danger, free).Clicked() {
			ui.After(func() { s.deregister(i) })
		}
	})
}

// objectField is a field for an object in JSON.
func objectField(text *string, label, about string, height float32) {
	ui.Column().FillWidth().Gap(6).Children(func() {
		ui.Text(tr(label) + " (" + tr(about) + ")").FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		ui.TextArea(text, tr(label), "").Mono().FontSize(12).FillWidth().Height(height)
	})
}

// formField is a field below its name.
func formField(text *string, label, hint string, on bool) ui.Box {
	var box ui.Box
	ui.Column().FillWidth().Gap(6).Children(func() {
		ui.Text(tr(label)).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		box = ui.TextField(text, tr(label), tr(hint)).FillWidth().Disabled(!on)
	})
	return box
}

func (s *nacosServices) declareDialogs() {
	s.declareForm()
	s.declareInstanceForm()
	s.declareTable()
}

// nacosForm is a dialog with what it is about, its fields and why it failed. It reports
// whether the user agreed or gave up.
func nacosForm(title, intro, action string, width float32, busy bool, failure string, fields func()) (agreed, left bool) {
	cancelled := false
	dismissed, closed := dialog{title: tr(title), width: width, fills: true, stays: true}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			if intro != "" {
				ui.Wrap(intro).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			}
			fields()
			if failure != "" {
				ui.Wrap(failure).FontSize(12).Color(danger).FillWidth()
			}
		})
	}, func() {
		ui.Spacer()
		cancelled = enabled(textButton(tr("Cancel"), outlineButton, nil), !busy).Clicked()
		agreed = enabled(textButton(tr(action), primaryButton, nil), !busy).Clicked()
	})
	return agreed && !busy, (cancelled || dismissed || closed) && !busy
}

func (s *nacosServices) declareForm() {
	form := s.form
	if form == nil {
		return
	}
	title := "Create Nacos service"
	if form.editing {
		title = "Edit Nacos service"
	}
	agreed, left := nacosForm(title, tr("Manage service metadata and protection threshold."), "Save", 576, form.busy, form.failure, func() {
		inColumns(2, 2, func(i int) {
			if i == 0 {
				name := formField(&form.name, "Service name", "", !form.editing)
				if !form.editing {
					name.AutoFocus()
				}
				return
			}
			formField(&form.group, "Group", "", !form.editing)
		})
		threshold := formField(&form.threshold, "Protection threshold", "For example 0.5", true)
		if form.editing {
			threshold.AutoFocus()
		}
		objectField(&form.metadata, "Metadata", "JSON object", 96)
		objectField(&form.selector, "Selector", "JSON object, optional", 80)
	})
	if agreed {
		ui.After(s.submit)
	} else if left {
		s.form = nil
	}
}

func (s *nacosServices) declareInstanceForm() {
	form := s.instance
	if form == nil {
		return
	}
	title, about, action := "Register persistent instance", tr("DBX does not register ephemeral instances because it cannot maintain their heartbeat."), "Register instance"
	if form.of != nil {
		title, about, action = "Edit instance", form.of.address(), "Save"
	}
	agreed, left := nacosForm(title, about, action, 512, form.busy, form.failure, func() {
		if form.of != nil {
			formField(&form.weight, "Weight", "", true).AutoFocus()
			objectField(&form.metadata, "Metadata", "JSON object", 144)
			return
		}
		inColumns(2, 4, func(i int) {
			switch i {
			case 0:
				formField(&form.ip, "IP address", "", true).AutoFocus()
			case 1:
				formField(&form.port, "Port", "", true)
			case 2:
				formField(&form.cluster, "Cluster", "", true)
			case 3:
				formField(&form.weight, "Weight", "", true)
			}
		})
		objectField(&form.metadata, "Metadata", "JSON object", 80)
	})
	if agreed {
		ui.After(s.submitInstance)
	} else if left {
		s.instance = nil
	}
}

func (i *nacosInstance) address() string {
	return fmt.Sprintf("%s:%d · %s", i.IP, i.Port, i.cluster())
}

// declareTable shows the metadata of an instance as a table.
func (s *nacosServices) declareTable() {
	if s.facts == nil {
		return
	}
	cancelled := false
	dismissed, closed := dialog{title: tr("Instance metadata"), width: 672}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Text(s.facts.address()).FontSize(14).Color(mutedInk)
			ui.Column().FillWidth().Radius(6).Border(1, hairline).Clip().Children(func() {
				line := func(name, value func()) {
					ui.Row().FillWidth().DrawOver(drawLowerEdge).Children(func() {
						ui.Row().WidthPercent(33).Shrink(0).PadX(12).PadY(8).Children(name)
						ui.Row().Basis(0).Grow(1).MinWidth(0).PadX(12).PadY(8).Children(value)
					})
				}
				heading := func(text string) func() {
					return func() { ui.Text(tr(text)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk) }
				}
				ui.Column().FillWidth().Background(muted.WithAlpha(muted.Alpha * 0.85)).Children(func() { line(heading("Key"), heading("Value")) })
				cell := func(text string, weight float32) func() {
					return func() {
						ui.Wrap(text).FontSize(12).Mono().Weight(weight).Color(ink).FillWidth().OverflowWrap(ui.OverflowWrapAnywhere)
					}
				}
				for i, pair := range pairsOf(s.facts.Metadata) {
					ui.KeyInt(i)
					line(cell(pair[0], gfx.WeightMedium), cell(cmp.Or(pair[1], " "), gfx.WeightRegular))
				}
			})
		})
	}, func() {
		ui.Spacer()
		cancelled = textButton(tr("Cancel"), outlineButton, nil).Clicked()
	})
	if cancelled || dismissed || closed {
		s.facts = nil
	}
}
