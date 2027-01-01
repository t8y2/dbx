package main

import (
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

func (s *consulServices) declare() {
	if !s.asked {
		s.load()
	}
	ui.Row().Fill().Children(func() {
		ui.Column().Width(256).Shrink(0).FillHeight().DrawOver(drawRightEdge).Children(s.declareList)
		ui.Scroll().Basis(0).Grow(1).MinWidth(0).FillHeight().Pad(16).Children(func() {
			ui.Column().FillWidth().Gap(16).Children(func() {
				s.declareHead()
				if len(s.problems) > 0 {
					declareConsulProblems(s.problems)
				}
				if s.form.open {
					s.declareForm()
				}
				s.declareRows()
				s.declareLocal()
			})
		})
	})
}

// declareConsulProblems tells which parts of a page are missing, and why.
func declareConsulProblems(problems []consulProblem) {
	ui.Column().FillWidth().Shrink(0).Pad(12).Gap(4).Radius(6).Border(1, amber500.WithAlpha(0.45)).Background(amber500.WithAlpha(0.08)).Children(func() {
		for _, one := range problems {
			ui.Key(one.part)
			ui.Wrap(tr(one.part) + ": " + one.text).FontSize(12).LineHeight(16).Color(amberStrong).FillWidth()
		}
	})
}

func (s *consulServices) declareList() {
	title, search, none, missing := "Catalog services", "Search all services", "No visible services", "No matching services"
	if s.byNode {
		title, search, none, missing = "Catalog nodes", "Search all nodes", "No visible nodes", "No matching nodes"
	}
	ui.Column().FillWidth().Shrink(0).PadX(12).PadBottom(12).Gap(8).DrawOver(drawLowerEdge).Children(func() {
		ui.Row().FillWidth().Height(44).Items(ui.Center).MarginBottom(-8).Children(func() {
			ui.Text(tr(title)).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			ui.Spacer()
			if enabled(glyphButton("Refresh", 28, lucide.RefreshCcw, 14), !s.loading).Clicked() {
				ui.After(s.load)
			}
		})
		ui.Row().FillWidth().Gap(4).Children(func() {
			for _, nodes := range []bool{false, true} {
				name := "Service"
				if nodes {
					name = "Node"
				}
				if choiceButton(tr(name), s.byNode == nodes).Basis(0).Grow(1).Justify(ui.Center).Clicked() {
					ui.After(func() { s.turn(nodes) })
				}
			}
		})
		if ui.TextField(&s.query, tr(search), tr(search)).Icon(lucide.Search).FillWidth().Height(32).FontSize(12).Changed() {
			s.at = 1
		}
	})
	names := s.found()
	ui.Scroll().Lazy().FillWidth().Basis(0).Grow(1).MinHeight(0).PadY(4).Children(func() {
		for _, name := range pageOf(names, &s.at) {
			ui.Key(name)
			row := ui.ButtonBase(name).FillWidth().Height(44).Shrink(0).PadX(12).Items(ui.Center).Justify(ui.Start).Focus(focusLook())
			if name == s.chosen() {
				row.Background(accent)
			} else {
				row.Hover(ui.Look{}.Background(muted))
			}
			row.Children(func() { ui.Text(name).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis() })
			if row.Clicked() {
				ui.After(func() { s.choose(name) })
			}
		}
		switch {
		case len(names) > 0:
		case s.loading:
			ui.Row().FillWidth().Height(44).Center().Children(func() { ui.Spinner().Size(16, 16) })
		case len(s.all(s.byNode)) > 0:
			ui.Text(tr(missing)).FontSize(12).Color(mutedInk).Margin(12)
		default:
			ui.Text(tr(none)).FontSize(12).Color(mutedInk).Margin(12)
		}
	})
	if len(names) > consulPageSize {
		ui.Row().FillWidth().Height(37).Shrink(0).Gap(4).Items(ui.Center).Justify(ui.Center).DrawOver(drawUpperEdge).Children(func() {
			declareConsulPages(len(names), &s.at)
		})
	}
}

func (s *consulServices) declareHead() {
	kind, none := "Catalog services", "Services"
	if s.byNode {
		kind, none = "Catalog nodes", "Nodes"
	}
	blocked := s.blocked()
	ui.Row().FillWidth().Shrink(0).PadBottom(12).Gap(12).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Items(ui.Start).Children(func() {
			ui.Text(tr(kind)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
			ui.Text(firstText(s.chosen(), tr(none))).FontSize(18).LineHeight(28).Weight(gfx.WeightSemibold).Color(ink).Ellipsis()
			s.page.declareTarget(s.verifying, blocked)
		})
		if declareWatching(&s.names, true) {
			ui.After(func() {
				if s.watches {
					s.stop()
				} else {
					s.startWatches()
				}
			})
		}
		register := enabled(textButton("Register", primaryButton, &lucide.Plus), blocked == "")
		if blocked != "" {
			register.Tooltip(blocked)
		}
		if register.Clicked() {
			s.form.open = !s.form.open
		}
	})
}

// declareTarget names the agent that is written to, or says that none is.
func (p *consulPage) declareTarget(verifying bool, blocked string) {
	tint, text := successInk, tr("Verifying Agent target")
	switch target := p.settings().Target; {
	case verifying:
		tint = mutedInk
	case blocked != "":
		tint, text = amberStrong, trf("Agent target: %s", tr("unknown - writes disabled"))
	default:
		text = trf("Agent target: %s", target.Node+" ("+target.Address+")")
	}
	toneBadge(text, tint)
}

func (s *consulServices) declareForm() {
	f := &s.form
	consulPanel("register", tr("HTTP Agent registrations belong to the target Agent runtime and do not modify its persistent configuration files."), func() {
		inColumns(2, 4, func(i int) {
			switch i {
			case 0:
				formField(&f.name, "Name", "", !f.busy)
			case 1:
				formField(&f.id, "ID", "", !f.busy)
			case 2:
				formField(&f.address, "Address", "", !f.busy)
			case 3:
				formField(&f.port, "Port", "0", !f.busy)
			}
		})
		formField(&f.tags, "Tags (comma-separated)", "", !f.busy)
	}, func() {
		if textButton("Cancel", outlineButton, nil).Clicked() {
			f.open = false
		}
		ready := !f.busy && s.blocked() == "" && strings.TrimSpace(f.name) != ""
		if enabled(textButton(trf("Register on %s", s.page.settings().Target.Node), primaryButton, nil), ready).Clicked() {
			ui.After(s.register)
		}
	})
}

// consulBox is a part of a page with a name, how many there are and what turns its pages.
func consulBox(title string, count string, tools, content func()) {
	ui.Key(title)
	consulBoxOf(tr(title), count, tools, content)
}

// consulBoxOf is such a part that has a name of its own.
func consulBoxOf(heading string, count string, tools, content func()) {
	ui.Column().FillWidth().Shrink(0).Radius(8).Border(1, hairline).Clip().Children(func() {
		ui.Flow().FillWidth().PadX(12).PadY(8).Gap(8).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.3)).DrawOver(drawLowerEdge).Children(func() {
			ui.Row().Height(28).Gap(8).Items(ui.Center).Children(func() {
				ui.Text(heading).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
				ui.Row().Height(20).PadX(8).Radius(10).Items(ui.Center).Background(muted).Children(func() { ui.Text(count).FontSize(12).Color(ink) })
			})
			tools()
		})
		content()
	})
}

func consulNothing(text string) {
	ui.Row().FillWidth().PadX(12).PadY(32).Center().Children(func() { ui.Text(tr(text)).FontSize(12).Color(mutedInk) })
}

func (s *consulServices) declareRows() {
	pages := func(total int) func() { return consulPages(total, &s.rowsAt, func() { s.open = "" }) }
	if s.byNode {
		services := s.ofNode()
		consulBox("Node services", strconv.Itoa(len(services)), pages(len(services)), func() { s.declareNode(services) })
		return
	}
	consulBox("Catalog instances", strconv.Itoa(len(s.instances)), pages(len(s.instances)), s.declareInstances)
}

// instanceShares is the room that the columns of the instances take.
var instanceShares = []float32{24, 17, 18, 18, 23}

func instanceRow(cell func(i int)) {
	ui.Row().FillWidth().Items(ui.Center).Children(func() {
		for i, share := range instanceShares {
			ui.KeyInt(i)
			ui.Column().Basis(0).Grow(share).MinWidth(0).PadX(12).PadY(10).Gap(2).Children(func() { cell(i) })
		}
	})
}

func (s *consulServices) declareInstances() {
	ui.Row().FillWidth().Background(muted.WithAlpha(muted.Alpha * 0.1)).DrawOver(drawLowerEdge).Children(func() {
		instanceRow(func(i int) {
			name := []string{"Node", "Service ID", "Address", "Tags", "Metadata"}[i]
			ui.Text(tr(name)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk).Ellipsis()
		})
	})
	if len(s.instances) == 0 {
		if !s.loading {
			consulNothing("No visible services")
		}
		return
	}
	for _, one := range pageOf(s.instances, &s.rowsAt) {
		ui.Key(one.key())
		s.declareInstance(&one)
	}
}

// openRow is a row that shows more when it is pressed, and less again.
func openRow(label string, open bool) ui.Box {
	row := ui.ButtonBase(label).FillWidth().Justify(ui.Start).Items(ui.Center).Focus(focusLook()).DrawOver(drawLowerEdge).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4)))
	if open {
		row.Background(muted.WithAlpha(muted.Alpha * 0.4))
	}
	return row
}

func (s *consulServices) declareInstance(one *consulInstance) {
	open := s.open == one.key()
	row := openRow(one.Name+" "+one.Service, open)
	row.Children(func() {
		instanceRow(func(i int) {
			switch i {
			case 0:
				ui.Text(one.Name).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
				readCell(one.Datacenter + " · " + strconv.Itoa(len(one.Meta)) + " " + tr("Metadata"))
			case 1:
				readCell(orDash(one.Service)).Mono()
			case 2:
				readCell(firstText(one.Own, one.Address) + ":" + strconv.Itoa(one.Port)).Mono().Color(ink)
			case 3:
				declareTags(one.Tags)
			case 4:
				readCell(orDash(strings.Join(paired(one.About), ", ")))
			}
		})
	})
	if row.Clicked() {
		if s.open = one.key(); open {
			s.open = ""
		}
	}
	if !open {
		return
	}
	ui.Column().FillWidth().Pad(12).DrawOver(drawLowerEdge).Background(muted.WithAlpha(muted.Alpha * 0.1)).Children(func() {
		consulFacts([]consulFact{
			{"ServiceKind", firstText(one.Kind, tr("standard")), nil}, {"CreateIndex / ModifyIndex", fmt.Sprintf("%d / %d", one.Created, one.Modified), nil},
			{"Passing / Warning", one.Weights.String(), nil}, {"Node ID", orDash(one.ID), nil},
			{"Node meta", "", paired(one.Meta)}, {"Service meta", "", paired(one.About)},
		})
	})
}

func declareTags(tags []string) {
	if len(tags) == 0 {
		readCell("-")
		return
	}
	ui.Flow().Gap(4).Children(func() {
		for _, tag := range tags {
			toneBadge(tag, ink)
		}
	})
}

// consulFact is a name with a value, or with several that take the whole width.
type consulFact struct {
	name, value string
	many        []string
}

// consulFacts shows four short facts beside each other and the long ones below them.
func consulFacts(facts []consulFact) {
	ui.Column().FillWidth().Radius(6).Border(1, hairline).Background(paper).Clip().Children(func() {
		short := slices.DeleteFunc(slices.Clone(facts), func(f consulFact) bool { return f.value == "" })
		for at := 0; at < len(short); at += 4 {
			ui.KeyInt(at)
			ui.Row().FillWidth().DrawOver(drawLowerEdge).Children(func() {
				for i := at; i < min(at+4, len(short)); i++ {
					ui.KeyInt(i)
					ui.Column().Basis(0).Grow(1).MinWidth(0).PadX(12).PadY(8).Gap(4).Children(func() {
						ui.Text(tr(short[i].name)).FontSize(12).Color(mutedInk).Ellipsis()
						ui.Text(short[i].value).FontSize(12).Mono().Color(ink).Ellipsis().EllipsisTooltip(true)
					})
				}
			})
		}
		for _, one := range facts {
			if one.value != "" {
				continue
			}
			ui.Key(one.name)
			ui.Column().FillWidth().PadX(12).PadY(8).Gap(6).DrawOver(drawLowerEdge).Children(func() {
				ui.Text(tr(one.name)).FontSize(12).Color(mutedInk)
				if len(one.many) == 0 {
					ui.Text("-").FontSize(12).Color(ink)
				}
				ui.Flow().FillWidth().Gap(6).Children(func() {
					for _, text := range one.many {
						ui.Row().PadX(6).PadY(2).Radius(4).Background(muted).MaxWidth(600).Children(func() { ui.Wrap(text).FontSize(12).Mono().Color(ink) })
					}
				})
			})
		}
	})
}

func (s *consulServices) declareNode(services []consulService) {
	if s.onNode == nil {
		if !s.loading {
			consulNothing("No visible services")
		}
		return
	}
	node := &s.onNode.Node
	ui.Column().FillWidth().Pad(12).Gap(12).DrawOver(drawLowerEdge).Children(func() {
		ui.Row().Gap(8).Children(func() {
			toneBadge(orDash(node.Address), ink)
			toneBadge(orDash(node.Datacenter), ink)
		})
		ui.Row().FillWidth().PadX(10).PadY(8).Radius(6).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
			readCell(tr("Node meta") + " · " + orDash(strings.Join(paired(node.Meta), ", ")))
		})
	})
	if len(services) == 0 {
		consulNothing("No visible services")
		return
	}
	for _, one := range pageOf(services, &s.rowsAt) {
		ui.Key(one.ID)
		open := s.open == one.ID
		row := openRow(one.Name+" "+one.ID, open)
		row.Children(func() {
			ui.Column().Basis(0).Grow(1).MinWidth(0).PadX(12).PadY(10).Gap(4).Children(func() {
				ui.Row().FillWidth().Gap(8).Items(ui.Center).MinWidth(0).Children(func() {
					ui.Text(one.Name).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
					readCell(one.ID).Mono()
					readCell(firstText(one.Address, node.Address) + ":" + strconv.Itoa(one.Port)).Mono()
				})
				readCell(tr("Service meta") + " · " + orDash(strings.Join(paired(one.Meta), ", ")))
			})
		})
		if row.Clicked() {
			if s.open = one.ID; open {
				s.open = ""
			}
		}
		if !open {
			continue
		}
		var places []string
		for _, name := range slices.Sorted(maps.Keys(one.Places)) {
			places = append(places, fmt.Sprintf("%s=%s:%d", name, one.Places[name].Address, one.Places[name].Port))
		}
		ui.Column().FillWidth().Pad(12).DrawOver(drawLowerEdge).Background(muted.WithAlpha(muted.Alpha * 0.1)).Children(func() {
			consulFacts([]consulFact{
				{"Passing / Warning", one.Weights.String(), nil}, {"Tags", "", one.Tags}, {"Service meta", "", paired(one.Meta)}, {"TaggedAddresses", "", places},
			})
		})
	}
}

func (s *consulServices) declareLocal() {
	found, blocked := s.foundLocal(), s.blocked()
	count := strconv.Itoa(len(s.local))
	if strings.TrimSpace(s.localFind.Text()) != "" {
		count = strconv.Itoa(len(found)) + " / " + count
	}
	consulBox("Local Agent services", count, func() {
		if ui.TextField(&s.localFind, tr("Search local Agent services"), tr("Search local Agent services")).Icon(lucide.Search).Width(300).Height(28).FontSize(12).Changed() {
			s.localAt, s.localOpen = 1, ""
		}
		ui.Spacer()
		ui.Row().Height(28).Gap(8).Items(ui.Center).Children(func() {
			declareConsulPages(len(found), &s.localAt)
			tint, text := successInk, "Writable"
			if s.verifying {
				tint, text = mutedInk, "Verifying Agent target"
			} else if blocked != "" {
				tint, text = mutedInk, "Read-only"
			}
			toneBadge(tr(text), tint)
		})
	}, func() {
		if blocked != "" && !s.verifying {
			ui.Row().FillWidth().PadX(12).PadY(8).Gap(8).Background(amber500.WithAlpha(0.08)).DrawOver(drawLowerEdge).Children(func() {
				ui.Icon(lucide.LockKeyhole).Size(14, 14).Shrink(0).Color(amberStrong)
				ui.Wrap(blocked).FontSize(12).LineHeight(16).Color(amberStrong).Basis(0).Grow(1)
			})
		}
		if s.told != "" {
			ui.Row().FillWidth().PadX(12).PadY(8).DrawOver(drawLowerEdge).Children(func() {
				ui.Wrap(s.told).FontSize(12).LineHeight(16).Color(successInk).FillWidth()
			})
		}
		switch {
		case len(found) > 0:
			for _, one := range pageOf(found, &s.localAt) {
				ui.Key(one.ID)
				s.declareOwn(one, blocked)
			}
		case len(s.local) > 0:
			consulNothing("No matching services")
		case s.verifying:
			consulNothing("Loading...")
		default:
			consulNothing("No resources")
		}
	})
}

// declareOwn is a service of the agent, with what can be done with it.
func (s *consulServices) declareOwn(one consulService, blocked string) {
	open, paused := s.localOpen == one.ID, s.paused[one.ID]
	ui.Flow().FillWidth().Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		row := ui.ButtonBase(one.Name + " " + one.ID).Basis(280).Grow(1).MinWidth(0).Pad(12).Gap(12).Items(ui.Center).Justify(ui.Start).Focus(focusLook()).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4)))
		row.Children(func() {
			ui.Row().Size(32, 32).Shrink(0).Center().Radius(6).Background(muted).Children(func() { ui.Icon(lucide.ServerCog).Size(16, 16).Color(mutedInk) })
			ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
				ui.Row().FillWidth().Gap(8).Items(ui.Center).MinWidth(0).Children(func() {
					ui.Text(one.Name).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
					readCell(one.ID).Mono()
					if paused {
						toneBadge(tr("maintenance"), amberStrong)
					}
				})
				ui.Flow().FillWidth().Gap(6).Children(func() {
					address := one.Address
					if address == "" && s.agent != nil {
						address = s.agent.Address
					}
					ui.Text(address + ":" + strconv.Itoa(one.Port)).FontSize(12).LineHeight(20).Mono().Color(mutedInk)
					for _, tag := range one.Tags {
						toneBadge(tag, mutedInk)
					}
				})
			})
		})
		if row.Clicked() {
			ui.After(func() { s.showLocal(one.ID) })
		}
		ui.Row().Shrink(0).PadX(12).Gap(4).Items(ui.Center).Children(func() {
			if s.busy == one.ID {
				ui.Spinner().Size(14, 14)
			}
			if blocked == "" {
				label, icon := "Enable maintenance", &lucide.Wrench
				if paused {
					label, icon = "Disable maintenance", &lucide.CircleCheck
				}
				if enabled(keysButton(label, icon), s.busy == "").Clicked() {
					ui.After(func() { s.maintain(one, !paused) })
				}
			}
			remove := enabled(keysButton("Deregister", &lucide.Trash2), blocked == "" && s.busy == "")
			if blocked != "" {
				remove.Tooltip(blocked)
			}
			if remove.Clicked() {
				ui.After(func() { s.deregister(one) })
			}
		})
	})
	if !open || s.detail == nil {
		return
	}
	ui.Column().FillWidth().Pad(12).DrawOver(drawLowerEdge).Children(func() {
		more := s.detail
		consulFacts([]consulFact{
			{"Kind", firstText(more.Kind, tr("standard")), nil}, {"Datacenter", orDash(more.Datacenter), nil}, {"EnableTagOverride", strconv.FormatBool(more.TagsChange), nil},
			{"Passing / Warning", more.Weights.String(), nil}, {"Metadata", "", paired(more.Meta)},
		})
	})
}
