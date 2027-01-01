package main

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

var (
	consulStates = words{{consulAny, "All states"}, {consulPassing, "Passing"}, {consulWarning, "Warning"}, {consulCritical, "Critical"}}
	consulShown  = append(consulStates[:4:4], words{{consulPaused, "maintenance"}}...)
	consulSorts  = words{
		{consulTTL, "TTL"}, {"http", "HTTP"}, {"tcp", "TCP"}, {"grpc", "gRPC"}, {"docker", "Docker"}, {"script", "Script"},
		{consulPaused, "maintenance"}, {"service", "Service"}, {"node", "Node"},
	}
)

// checkTint is the color of how a check went.
func checkTint(state string) gfx.Color {
	switch state {
	case consulPassing:
		return successInk
	case consulWarning:
		return amberStrong
	case consulPaused:
		return blue500
	}
	return danger
}

func (h *consulHealth) declare() {
	if !h.asked {
		h.load()
	}
	ui.Scroll().Fill().Pad(16).Children(func() {
		ui.Column().FillWidth().Gap(16).Children(func() {
			h.declareHead()
			h.declareSearch()
			if len(h.problems) > 0 {
				declareConsulProblems(h.problems)
			}
			if h.form.open {
				h.declareForm()
			}
			h.declareChecks()
			h.declarePicked()
			h.declareInstances()
			h.declareLocal()
		})
	})
}

func (h *consulHealth) declareHead() {
	blocked := h.blocked()
	ui.Row().FillWidth().Shrink(0).PadBottom(12).Gap(12).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Items(ui.Start).Children(func() {
			ui.Text(tr("Health checks")).FontSize(18).LineHeight(28).Weight(gfx.WeightSemibold).Color(ink).Ellipsis()
			h.page.declareTarget(h.verifying, blocked)
		})
		if declareWatching(&h.follower, h.question() != "") {
			ui.After(func() {
				if h.follower.running() {
					h.follower.end()
				} else {
					h.watch()
				}
			})
		}
		register := enabled(textButton("Register", primaryButton, &lucide.Plus), blocked == "")
		if blocked != "" {
			register.Tooltip(blocked)
		}
		if register.Clicked() {
			h.form.open = !h.form.open
		}
	})
}

// declareWatching is the button that watches and stops to, with how far that is. It reports
// whether it was pressed.
func declareWatching(f *consulFollower, can bool) bool {
	label, icon := "Start watch", &lucide.Radio
	if f.running() {
		label, icon = "Pause watch", &lucide.Pause
		ui.Text(trf("Watching index %s", firstText(f.index, "1"))).FontSize(12).Color(mutedInk).Shrink(0)
	}
	return enabled(compactButton(label, icon).Height(32), can).Clicked()
}

func (h *consulHealth) declareSearch() {
	ui.Column().FillWidth().Shrink(0).Pad(12).Gap(12).Radius(8).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.1)).Children(func() {
		ui.Flow().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			ui.Row().Gap(4).Children(func() {
				for _, one := range (words{{consulByState, "State"}, {consulByNode, "Node"}, {consulByService, "Service"}}) {
					ui.Key(one.value)
					if choiceButton(tr(one.text), h.by == one.value).Height(32).Clicked() {
						ui.After(func() { h.turn(one.value) })
					}
				}
			})
			h.declareQuestion()
			if ui.TextField(&h.find, tr("Search check name, ID, node, service, output, or notes"), tr("Search check name, ID, node, service, output, or notes")).Icon(lucide.Search).Basis(256).Grow(1).MinWidth(0).Height(32).FontSize(12).Changed() {
				h.narrow()
			}
			h.pick("Status", &h.status, consulShown.options())
			sorts, named := options{{consulAny, tr("All check types")}}, consulSorts.options()
			for _, sort := range h.sorts() {
				sorts = append(sorts, struct{ value, name string }{sort, named.name(sort)})
			}
			h.pick("Type", &h.sort, sorts)
			if h.narrowed() && keysButton("Clear filters", &lucide.X).Clicked() {
				ui.After(h.widen)
			}
		})
		h.declareCounts()
	})
}

// pick is a select that narrows what shows.
func (h *consulHealth) pick(label string, value *string, from options) {
	ui.Key(label)
	if now, _ := choose(label, *value, from); now != *value {
		*value = now
		h.narrow()
	}
}

// declareQuestion is what the checks are asked for.
func (h *consulHealth) declareQuestion() {
	if h.by == consulByState {
		ui.Key("state")
		if now, _ := choose("State", h.state, consulStates.options()); now != h.state {
			h.state = now
			ui.After(h.reload)
		}
		return
	}
	label := "Service name"
	if h.by == consulByNode {
		label = "Node name"
	}
	ui.Key(h.by)
	ui.Row().Gap(4).Items(ui.Center).Children(func() {
		sent := ui.TextField(&h.draft, tr(label), tr(label)).Width(220).Height(32).FontSize(12).Submitted()
		name := strings.TrimSpace(h.draft)
		if enabled(textButton("Query", primaryButton, nil), name != "").Clicked() || sent && name != "" {
			h.name = name
			ui.After(h.reload)
		}
	})
}

// declareCounts tells how many checks went how, and shows only those that are pressed.
func (h *consulHealth) declareCounts() {
	counts := map[string]int{}
	shown := 0
	for i := range h.checks {
		counts[h.checks[i].state()]++
		if h.matches(&h.checks[i]) {
			shown++
		}
	}
	ui.Flow().FillWidth().PadTop(12).Gap(8).Items(ui.Center).DrawOver(drawUpperEdge).Children(func() {
		ui.Text(trf("%s of %s checks", strconv.Itoa(shown), strconv.Itoa(len(h.checks)))).FontSize(12).Color(mutedInk)
		for _, one := range consulShown[1:] {
			ui.Key(one.value)
			tint := checkTint(one.value)
			label := tr(one.text) + " " + strconv.Itoa(counts[one.value])
			badge := ui.ButtonBase(label).Height(22).PadX(8).Radius(11).Border(1, tint.WithAlpha(0.45)).Items(ui.Center).Focus(focusLook()).Hover(ui.Look{}.Background(muted))
			if h.status == one.value {
				badge.Background(tint.WithAlpha(0.12))
			}
			badge.Children(func() { ui.Text(label).FontSize(11).Weight(gfx.WeightMedium).Color(tint) })
			if badge.Clicked() {
				if h.status == one.value {
					h.status = consulAny
				} else {
					h.status = one.value
				}
				h.narrow()
			}
		}
	})
}

// consulPages turns the pages of a box. turned is called when another one shows.
func consulPages(total int, at *int, turned func()) func() {
	return func() {
		if total <= consulPageSize {
			return
		}
		ui.Spacer()
		ui.Row().Gap(4).Items(ui.Center).Children(func() {
			before := *at
			if declareConsulPages(total, at); before != *at && turned != nil {
				turned()
			}
		})
	}
}

func (h *consulHealth) declareChecks() {
	title := tr("Cluster health")
	switch h.by {
	case consulByNode:
		title = trf("Node health: %s", orDash(h.name))
	case consulByService:
		title = trf("Service health: %s", orDash(h.name))
	}
	checks := h.found(h.checks)
	ui.Key("cluster")
	consulBoxOf(title, strconv.Itoa(len(checks)), consulPages(len(checks), &h.at, func() { h.picked = "" }), func() {
		for _, one := range pageOf(checks, &h.at) {
			ui.Key(one.key())
			open := h.picked == one.key()
			row := openRow(one.Name+" "+one.ID, open)
			row.Children(func() { declareCheck(&one) })
			if row.Clicked() {
				if h.picked = one.key(); open {
					h.picked = ""
				}
			}
		}
		switch {
		case h.loading:
			consulNothing("Loading...")
		case len(checks) == 0:
			consulNothing("No matching health checks")
		}
	})
}

// declareCheck tells how a check went, what it is about and what it said.
func declareCheck(c *consulCheck) {
	ui.Row().Basis(0).Grow(1).MinWidth(0).PadX(16).PadY(10).Gap(12).Items(ui.Center).Children(func() {
		state := c.state()
		icon := lucide.CircleX
		switch state {
		case consulPassing:
			icon = lucide.CircleCheck
		case consulWarning, consulPaused:
			icon = lucide.TriangleAlert
		}
		ui.Row().Size(32, 32).Shrink(0).Center().Radius(16).Background(muted).Children(func() { ui.Icon(icon).Size(16, 16).Color(checkTint(state)) })
		ui.Column().Basis(0).Grow(4).MinWidth(0).Gap(4).Children(func() {
			ui.Flow().FillWidth().Gap(6).Items(ui.Center).Children(func() {
				ui.Text(c.Name).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
				said := consulShown.options().name(state)
				if state == "unknown" {
					said = tr("Unknown")
				}
				toneBadge(said, checkTint(state))
				toneBadge(consulSorts.options().name(c.sort()), mutedInk)
			})
			readCell(c.ID).Mono().FontSize(11)
		})
		ui.Column().Basis(0).Grow(3).MinWidth(0).Gap(2).Children(func() {
			about := "Node"
			if c.Service != "" {
				about = "Service"
			}
			ui.Text(tr(about)).FontSize(10).Color(mutedInk)
			readCell(firstText(c.ServiceName, c.Node)).Weight(gfx.WeightMedium).Color(ink)
			if c.Service != "" {
				readCell(c.Node)
			}
		})
		ui.Column().Basis(0).Grow(4).MinWidth(0).Gap(2).Children(func() {
			ui.Text(tr("Output")).FontSize(10).Color(mutedInk)
			readCell(orDash(strings.TrimSpace(strings.ReplaceAll(firstText(c.Output, c.Notes), "\n", " "))))
		})
	})
}

func (h *consulHealth) declarePicked() {
	if h.picked == "" {
		return
	}
	for i := range h.checks {
		c := &h.checks[i]
		if c.key() != h.picked {
			continue
		}
		ui.Key("details")
		ui.Column().FillWidth().Shrink(0).Radius(8).Border(1, hairline).Clip().Children(func() {
			ui.Row().FillWidth().Height(44).PadLeft(12).PadRight(8).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.3)).DrawOver(drawLowerEdge).Children(func() {
				ui.Text(trf("%s details", c.Name)).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
				ui.Spacer()
				if glyphButton("Close", 28, lucide.CircleX, 14).Clicked() {
					h.picked = ""
				}
			})
			for at, pair := range [][2]consulFact{
				{{"Check ID", c.ID, nil}, {"Service ID", c.Service, nil}},
				{{"Notes", c.Notes, nil}, {"Output", c.Output, nil}},
				{{"Definition", string(c.Definition), nil}, {"CreateIndex / ModifyIndex", fmt.Sprintf("%d / %d", c.Created, c.Modified), nil}},
			} {
				ui.KeyInt(at)
				ui.Row().FillWidth().DrawOver(drawLowerEdge).Children(func() {
					for i, fact := range pair {
						ui.KeyInt(i)
						ui.Column().Basis(0).Grow(1).MinWidth(0).Pad(12).Gap(4).Children(func() {
							ui.Text(tr(fact.name)).FontSize(12).Color(mutedInk)
							ui.Wrap(orDash(strings.TrimSpace(fact.value))).FontSize(12).LineHeight(16).Mono().Color(ink).FillWidth()
						})
					}
				})
			}
		})
		return
	}
}

func (h *consulHealth) declareInstances() {
	if h.by != consulByService || len(h.instances) == 0 {
		return
	}
	consulBox("Service instances", strconv.Itoa(len(h.instances)), consulPages(len(h.instances), &h.instancesAt, nil), func() {
		for _, one := range pageOf(h.instances, &h.instancesAt) {
			ui.Key(one.Node.Name + "\x00" + one.Service.ID)
			ui.Row().FillWidth().PadX(12).PadY(10).Gap(8).DrawOver(drawLowerEdge).Children(func() {
				ui.Text(one.Node.Name).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
				readCell(firstText(one.Service.Address, one.Node.Address) + ":" + strconv.Itoa(one.Service.Port) + " · " + one.Service.ID)
			})
		}
	})
}

func (h *consulHealth) declareLocal() {
	checks, blocked := h.found(h.local), h.blocked()
	count := strconv.Itoa(len(checks))
	if h.narrowed() {
		count += " / " + strconv.Itoa(len(h.local))
	}
	consulBox("Local Agent checks", count, consulPages(len(checks), &h.localAt, nil), func() {
		for _, one := range pageOf(checks, &h.localAt) {
			ui.Key(one.ID)
			ui.Row().FillWidth().Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
				declareCheck(&one)
				h.declareActs(one, blocked)
			})
		}
		if len(checks) == 0 && !h.loading {
			consulNothing("No matching health checks")
		}
	})
}

// declareActs are what can be done with a check of the agent.
func (h *consulHealth) declareActs(c consulCheck, blocked string) {
	free := blocked == "" && h.busy == ""
	act := func(name string, icon gfx.Icon) bool {
		button := enabled(glyphButton(name, 28, icon, 14), free)
		if blocked != "" {
			button.Tooltip(blocked)
		}
		return button.Clicked()
	}
	ui.Row().Shrink(0).PadRight(12).Items(ui.Center).Children(func() {
		if h.busy == c.ID {
			ui.Spinner().Size(14, 14)
		}
		if c.sort() == consulTTL {
			if act("TTL pass", lucide.CircleCheck) {
				ui.After(func() { h.tell(c, consulPassing) })
			}
			if act("TTL warn", lucide.TriangleAlert) {
				ui.After(func() { h.tell(c, consulWarning) })
			}
			if act("TTL fail", lucide.CircleX) {
				ui.After(func() { h.tell(c, consulCritical) })
			}
		}
		if act("Deregister", lucide.Trash2) {
			ui.After(func() { h.deregister(c) })
		}
	})
}

func (h *consulHealth) declareForm() {
	f, free, node := &h.form, h.busy == "", h.page.settings().Target.Node
	fields := []func(){
		func() { formField(&f.name, "Name", "", free) },
		func() { formField(&f.id, "ID", "", free) },
		func() { formField(&f.service, "Service ID", "", free) },
		func() {
			formChoice("Type", &f.sort, consulSorts[:6].options())
		},
	}
	add := func(text *string, label string) {
		fields = append(fields, func() { formField(text, label, "", free) })
	}
	switch f.sort {
	case consulTTL:
		add(&f.ttl, "TTL")
	case "script":
		add(&f.args, "Arguments")
	case "docker":
		add(&f.endpoint, "Container ID")
	default:
		add(&f.endpoint, "Endpoint")
	}
	if f.sort != consulTTL {
		add(&f.interval, "Interval")
		add(&f.timeout, "Timeout")
	}
	if f.sort == "docker" {
		add(&f.args, "Command arguments")
	}
	consulPanel("register", trf("Agent checks are runtime registrations on %s and are not persisted to Agent configuration files.", node), func() {
		inColumns(3, len(fields), func(i int) { fields[i]() })
	}, func() {
		if textButton("Cancel", outlineButton, nil).Clicked() {
			f.open = false
		}
		ready := free && h.blocked() == "" && strings.TrimSpace(f.name) != ""
		if enabled(textButton(trf("Register on %s", node), primaryButton, nil), ready).Clicked() {
			ui.After(h.register)
		}
	})
}

// formChoice is a select below its name.
func formChoice(label string, value *string, from options) {
	ui.Column().FillWidth().Gap(6).Children(func() {
		ui.Text(tr(label)).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		now, box := choose(label, *value, from)
		box.FillWidth()
		*value = now
	})
}

// consulPanel is a form on a page, with what to know before it is sent.
func consulPanel(key, hint string, fields, buttons func()) {
	ui.Key(key)
	ui.Column().FillWidth().Shrink(0).Pad(20).Gap(16).Radius(8).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.1)).Children(func() {
		if hint != "" {
			ui.Wrap(hint).FontSize(12).LineHeight(20).Color(amberStrong).FillWidth()
		}
		fields()
		ui.Flow().FillWidth().Gap(8).Justify(ui.End).Children(buttons)
	})
}
