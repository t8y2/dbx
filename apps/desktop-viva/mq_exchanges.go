package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

type mqExchange struct {
	Name       string `json:"name"`
	Type       string `json:"type"`
	Durable    bool   `json:"durable"`
	AutoDelete bool   `json:"autoDelete"`
	Internal   bool   `json:"internal"`
	Namespace  string `json:"namespace"`
}

// builtIn reports whether the exchange belongs to the server, which keeps it.
func (e *mqExchange) builtIn() bool {
	return e.Name == "" || strings.HasPrefix(e.Name, "amq.") || e.Internal
}

func (e *mqExchange) same(other *mqExchange) bool {
	return e != nil && e.Name == other.Name && e.Namespace == other.Namespace
}

// exchangeName is what the management pages of RabbitMQ call the exchange without a name.
func exchangeName(name string) string { return firstText(name, "(AMQP default)") }

type mqBinding struct {
	Source      string         `json:"source"`
	Destination string         `json:"destination"`
	Kind        string         `json:"destinationType"`
	RoutingKey  string         `json:"routingKey,omitempty"`
	Arguments   map[string]any `json:"arguments,omitempty"`
	Namespace   string         `json:"namespace,omitempty"`
}

// mqExchanges lists the exchanges of a virtual host and what is bound to one
// (ExchangesPanel.vue).
type mqExchanges struct {
	page    *mqPage
	request mqRequest
	pager   mqPager
	pause   mqPause
	search  string
	all     []mqExchange
	table   mqTable

	chosen  *mqExchange
	split   ui.SplitterState
	binding mqRequest
	bound   []mqBinding
	links   mqTable

	create mqExchangeForm
	bind   mqBindForm
}

func newMqExchanges(p *mqPage) *mqExchanges {
	return &mqExchanges{page: p, pager: newMqPager(), table: mqTable{name: "exchanges"}, links: mqTable{name: "bindings"}}
}

func (x *mqExchanges) load() {
	p := x.page
	mqRead(p, &x.request, "mq.exchanges", map[string]any{"ns": p.where(), "pagination": x.pager.asked(x.search, "name", false)}, func(page mqPageOf[mqExchange]) {
		if x.pager.take(page.Page, page.Size, page.Total, page.More) {
			x.load()
			return
		}
		x.all = page.Items
		for i := range x.all {
			if x.chosen.same(&x.all[i]) {
				return
			}
		}
		x.chosen, x.bound = nil, nil
	})
}

// place is the namespace of something in a list, which has its own in a list of all.
func (p *mqPage) placeOf(namespace string) mqPlace {
	place := p.where()
	place.Namespace = firstText(namespace, place.Namespace)
	return place
}

func (x *mqExchanges) choose(exchange *mqExchange) {
	x.binding = mqRequest{turn: x.binding.turn + 1}
	if x.bound = nil; x.chosen.same(exchange) {
		x.chosen = nil
		return
	}
	chosen := *exchange
	x.chosen = &chosen
	x.loadBindings()
}

func (x *mqExchanges) loadBindings() {
	e := x.chosen
	if e == nil {
		return
	}
	mqRead(x.page, &x.binding, "mq.bindings", map[string]any{"ns": x.page.placeOf(e.Namespace), "exchange": e.Name}, func(bound []mqBinding) { x.bound = bound })
}

func (x *mqExchanges) declare() {
	p := x.page
	if x.pause.over() {
		x.pager.page = 1
		x.load()
	}
	mqBar("", func() {
		if mqSearch(&x.search, "Search exchanges").Changed() {
			x.pause.start()
			ui.Canvas().RequestFrame()
		}
		if len(x.all) > 0 {
			ui.Text(fmt.Sprintf("%d / %d", len(x.all), x.pager.total)).FontSize(13).Color(mutedInk).Shrink(0)
		}
		ui.Spacer()
		mqRefresh(&x.request, x.load)
		create := pageButton("Create Exchange", &lucide.Plus, primaryButton)
		if p.allHosts() {
			create.Tooltip(tr("Select a specific namespace to create"))
		}
		if enabled(create, !x.request.busy && !p.allHosts()).Clicked() {
			x.create.show()
		}
	})
	switch {
	case x.request.failure != "":
		mqFailure(x.request.failure)
	case x.request.busy && len(x.all) == 0:
		mqNotice(tr("Loading..."))
	case len(x.all) == 0 && strings.TrimSpace(x.search) != "":
		mqNotice(tr("No matching exchanges"))
	case len(x.all) == 0:
		mqNotice(tr("No exchanges in this virtual host"))
	case x.chosen == nil:
		x.declareTable()
	default:
		mqPanes(&x.split, 0.5, x.declareTable, x.declareBindings)
	}
	x.create.declare(x)
	x.bind.declare(x)
}

func mqYes(on bool) string {
	if on {
		return tr("Yes")
	}
	return tr("No")
}

func (x *mqExchanges) declareTable() {
	p := x.page
	x.table.columns = []mqColumn{{name: "Name", width: 240, least: 120, grows: 1}}
	if p.allHosts() {
		x.table.columns = append(x.table.columns, mqColumn{name: "Namespace", width: 140, least: 80})
	}
	x.table.columns = append(x.table.columns, mqColumn{name: "Type", width: 110, least: 70}, mqColumn{name: "Durable", width: 100, least: 70}, mqColumn{name: "Auto-delete", width: 110, least: 70}, mqColumn{name: "Actions", width: 200, least: 100})
	x.table.declare(p.workspace, tr("Exchanges"), len(x.all), 42, func(i int, row ui.ListRow) {
		row.Element.Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4)))
		if x.chosen.same(&x.all[i]) {
			row.Element.Background(primaryInk.WithAlpha(0.08))
		}
		if row.Element.Clicked() {
			exchange := x.all[i]
			ui.After(func() { x.choose(&exchange) })
		}
	}, func(i, column int) {
		exchange := x.all[i]
		switch x.table.columns[column].name {
		case "Name":
			mqCellText(exchangeName(exchange.Name)).Weight(gfx.WeightMedium)
			if exchange.builtIn() {
				mqBadge(tr("Built-in"), amber500)
			}
		case "Namespace":
			mqCellText(orDash(exchange.Namespace))
		case "Type":
			mqBadge(exchange.Type, blue500)
		case "Durable":
			mqCellText(mqYes(exchange.Durable))
		case "Auto-delete":
			mqCellText(mqYes(exchange.AutoDelete))
		case "Actions":
			if mqAction("Bindings", outlineButton).Clicked() {
				ui.After(func() { x.choose(&exchange) })
			}
			if enabled(mqAction("Delete", dangerButton), !exchange.builtIn() && p.placeOf(exchange.Namespace).Namespace != rabbitAllHosts).Clicked() {
				ui.After(func() {
					place := p.placeOf(exchange.Namespace)
					p.ask("Delete", trf("Delete exchange \"%s\"? This action cannot be undone.", exchange.Name),
						mqOperation("Delete exchange", "virtual host", place.Namespace, "exchange", exchange.Name),
						"mq.deleteExchange", map[string]any{"ns": place, "name": exchange.Name}, x.load)
				})
			}
		}
	})
	x.pager.declare(x.request.busy, x.load)
}

func (x *mqExchanges) declareBindings() {
	p, e := x.page, x.chosen
	if e == nil { // it was just closed
		return
	}
	ui.Row().FillWidth().Height(44).Shrink(0).PadX(16).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Text(trf("Bindings from %s", exchangeName(e.Name))).FontSize(14).Weight(gfx.WeightSemibold).Color(ink).Ellipsis()
		ui.Spacer()
		mqRefresh(&x.binding, x.loadBindings)
		if pageButton("Bind", &lucide.Plus, outlineButton).Clicked() {
			x.bind.show(x)
		}
	})
	switch {
	case x.binding.failure != "":
		mqFailure(x.binding.failure)
		return
	case x.binding.busy && len(x.bound) == 0:
		mqNotice(tr("Loading..."))
		return
	case len(x.bound) == 0:
		mqNotice(tr("No bindings from this exchange"))
		return
	}
	x.links.columns = []mqColumn{{name: "Source", width: 160, least: 80, grows: 1}, {name: "Destination", width: 180, least: 80, grows: 1}}
	if p.allHosts() {
		x.links.columns = append(x.links.columns, mqColumn{name: "Namespace", width: 120, least: 80})
	}
	x.links.columns = append(x.links.columns, mqColumn{name: "Type", width: 110, least: 70}, mqColumn{name: "Routing key", width: 150, least: 80, grows: 1}, mqColumn{name: "Arguments", width: 160, least: 80, grows: 1}, mqColumn{name: "Actions", width: 100, least: 80})
	x.links.declare(p.workspace, trf("Bindings from %s", exchangeName(e.Name)), len(x.bound), 40, nil, func(i, column int) {
		link := x.bound[i]
		switch x.links.columns[column].name {
		case "Source":
			mqCellText(exchangeName(link.Source))
		case "Destination":
			mqCellText(link.Destination).Weight(gfx.WeightMedium)
		case "Namespace":
			mqCellText(orDash(link.Namespace))
		case "Type":
			if link.Kind == "exchange" {
				mqBadge(tr("Exchange"), blue500)
			} else {
				mqBadge(tr("Queue"), mutedInk)
			}
		case "Routing key":
			mqCellText(orDash(link.RoutingKey))
		case "Arguments":
			if len(link.Arguments) == 0 {
				mqQuietText("-")
			} else {
				mqCellText(mqArgument(link.Arguments)).Mono().FontSize(12)
			}
		case "Actions":
			if mqAction("Unbind", dangerButton).Clicked() {
				ui.After(func() {
					place := p.placeOf(firstText(link.Namespace, e.Namespace))
					p.ask("Unbind", trf("Remove the binding from \"%s\" to \"%s\"?", link.Source, link.Destination), linkOperation("Unbind", place, &link),
						"mq.unbind", map[string]any{"ns": place, "binding": link}, x.loadBindings)
				})
			}
		}
	})
}

func linkOperation(action string, place mqPlace, link *mqBinding) string {
	arguments := ""
	if len(link.Arguments) > 0 {
		arguments = mqArgument(link.Arguments)
	}
	return mqOperation(action, "virtual host", place.Namespace, "exchange", exchangeName(link.Source), link.Kind, link.Destination, "routing key", link.RoutingKey, "arguments", arguments)
}

type mqExchangeForm struct {
	mqDialog
	name, kind string
	durable    bool
	autoDelete bool
}

func (f *mqExchangeForm) show() {
	f.name, f.kind, f.durable, f.autoDelete = "", "direct", true, false
	f.mqDialog.show()
}

func (f *mqExchangeForm) submit(x *mqExchanges) {
	p, name := x.page, strings.TrimSpace(f.name)
	if name == "" {
		f.problem = tr("Exchange name is required")
		return
	}
	facts := []string{"virtual host", p.namespace, "exchange", name, "type", f.kind, "durable", fmt.Sprint(f.durable), "auto-delete", fmt.Sprint(f.autoDelete)}
	f.send(p, mqOperation("Create exchange", facts...), "mq.createExchange",
		map[string]any{"ns": p.where(), "name": name, "kind": f.kind, "durable": f.durable, "autoDelete": f.autoDelete}, x.load)
}

func (f *mqExchangeForm) declare(x *mqExchanges) {
	f.mqDialog.declare("new exchange", tr("Create Exchange"), "Create", func(agree func()) {
		mqFixed(tr("Virtual host"), x.page.namespace)
		mqField(tr("Name")+"*", func() {
			if ui.TextField(&f.name, tr("Name"), tr("e.g. dbx-events")).FillWidth().AutoFocus().Submitted() {
				agree()
			}
		})
		mqField(tr("Type")+"*", func() {
			ui.Select(&f.kind, []string{"direct", "fanout", "topic", "headers"}, func(kind string) string { return kind }).Label(tr("Type")).FillWidth()
		})
		mqCheck(&f.durable, "Durable")
		mqCheck(&f.autoDelete, "Auto-delete")
	}, func() { f.submit(x) })
}

// mqBindForm binds a queue or an exchange to the chosen exchange.
type mqBindForm struct {
	mqDialog
	link      mqBinding
	arguments string
	names     mqNameField
	queues    []string
	total     int
	asking    mqRequest
	pause     mqPause
}

func (f *mqBindForm) show(x *mqExchanges) {
	e := x.chosen
	f.link, f.arguments, f.queues, f.total = mqBinding{Source: e.Name, Kind: "queue", Namespace: e.Namespace}, "", nil, 0
	f.mqDialog.show()
	ui.After(func() { f.find(x.page) })
}

// find asks for queues whose name has what was typed.
func (f *mqBindForm) find(p *mqPage) {
	pager := newMqPager()
	fields := map[string]any{"ns": p.placeOf(f.link.Namespace), "opts": map[string]any{"includeNonPersistent": false}, "pagination": pager.asked(f.link.Destination, "name", false)}
	mqRead(p, &f.asking, "mq.topicPage", fields, func(page mqPageOf[mqTopic]) {
		f.queues, f.total = nil, page.Total
		for _, queue := range page.Items {
			f.queues = append(f.queues, queue.Short)
		}
	})
}

// mqArguments reads the arguments of a binding.
func mqArguments(text string) (map[string]any, error) {
	if strings.TrimSpace(text) == "" {
		return nil, nil
	}
	var value any
	if err := json.Unmarshal([]byte(text), &value); err != nil {
		return nil, err
	}
	arguments, ok := value.(map[string]any)
	if !ok {
		return nil, errors.New(tr("Arguments must be a JSON object"))
	}
	return arguments, nil
}

func (f *mqBindForm) submit(x *mqExchanges) {
	link := f.link
	link.Destination, link.RoutingKey = strings.TrimSpace(link.Destination), strings.TrimSpace(link.RoutingKey)
	if link.Destination == "" {
		f.problem = tr("Destination is required")
		return
	}
	arguments, err := mqArguments(f.arguments)
	if err != nil {
		f.problem = err.Error()
		return
	}
	link.Arguments = arguments
	place := x.page.placeOf(link.Namespace)
	f.send(x.page, linkOperation("Bind", place, &link), "mq.bind", map[string]any{"ns": place, "binding": link}, x.loadBindings)
}

func (f *mqBindForm) declare(x *mqExchanges) {
	if f.open && f.pause.over() {
		f.find(x.page)
	}
	f.mqDialog.declare("bind", trf("Bind to %s", exchangeName(f.link.Source)), "Bind", func(func()) {
		mqField(tr("Type")+"*", func() {
			kind, box := choose("Type", f.link.Kind, words{{"queue", "Queue"}, {"exchange", "Exchange"}}.options())
			box.FillWidth()
			f.link.Kind = kind
		})
		mqField(tr("Destination")+"*", func() {
			names, example := f.queues, tr("e.g. dbx-queue")
			if f.link.Kind == "exchange" {
				names, example = nil, tr("e.g. dbx-events")
			}
			if f.names.declare(&f.link.Destination, tr("Destination"), example, names) && f.link.Kind == "queue" {
				f.pause.start()
				ui.Canvas().RequestFrame()
			}
			if f.link.Kind == "queue" && f.total > len(f.queues) {
				mqHint(fmt.Sprintf("%d / %d", len(f.queues), f.total))
			}
		})
		mqField(tr("Routing key"), func() {
			ui.TextField(&f.link.RoutingKey, tr("Routing key"), tr("e.g. orders.*")).FillWidth()
		})
		mqField(tr("Arguments"), func() {
			ui.TextArea(&f.arguments, tr("Arguments"), tr("Optional JSON object, e.g. {\"x-match\": \"all\"}")).FillWidth().Height(76).Mono().FontSize(13)
		})
	}, func() { f.submit(x) })
}
