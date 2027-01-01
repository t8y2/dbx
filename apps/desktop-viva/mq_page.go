package main

import (
	"encoding/json"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const mqKind tabKind = "mq"

// mqSide is a tab of the page about a message queue. The names are those the web client
// stores.
type mqSide string

const (
	mqTenantsSide       mqSide = "tenants"
	mqNamespacesSide    mqSide = "namespaces"
	mqTopicsSide        mqSide = "topics"
	mqSubscriptionsSide mqSide = "subscriptions"
	mqGroupsSide        mqSide = "consumerGroups"
	mqMonitoringSide    mqSide = "monitoring"
	mqClientsSide       mqSide = "clients"
	mqProducersSide     mqSide = "producers"
	mqMessagesSide      mqSide = "messages"
	mqBrokerSide        mqSide = "broker"
	mqTraceSide         mqSide = "trace"
	mqPoliciesSide      mqSide = "policies"
	mqPermissionsSide   mqSide = "permissions"
	mqRawSide           mqSide = "raw"
)

var mqSideNames = map[mqSide]string{
	mqTenantsSide: "Tenants", mqNamespacesSide: "Namespaces", mqTopicsSide: "Topics", mqSubscriptionsSide: "Subscriptions",
	mqGroupsSide: "Consumer Groups", mqMonitoringSide: "Monitoring", mqClientsSide: "Clients", mqProducersSide: "Producers",
	mqMessagesSide: "Messages", mqBrokerSide: "Broker", mqTraceSide: "Trace", mqPoliciesSide: "Policies",
	mqPermissionsSide: "Permissions", mqRawSide: "Raw API",
}

// mqPanel is what a tab of the page shows. It is made when the user goes to the tab.
type mqPanel interface {
	// load reads what the panel shows, for the topic and the namespace of the page.
	load()
	declare()
}

// mqPage is the console of a message queue (MqAdminConsole.vue).
type mqPage struct {
	serverPage
	stored string // the look was read from
	looked mqLook

	side         mqSide
	panel        mqPanel
	tenant       string // the one of Pulsar that is open
	namespace    string
	topic        *mqTopic
	subscription string

	info    *mqInfo
	can     mqAbilities
	asking  mqRequest
	area    gfx.Rect
	confirm mqQuestion

	hosts        []string // the virtual hosts of RabbitMQ
	hosting      mqRequest
	newNamespace mqNamespaceForm

	sending *mqSender // a message in a dialog
}

// openMq shows the page of a connection, on a tenant when it is not empty.
func (w *workspace) openMq(at target, tenant string) *mqPage {
	page := showPage(w, at, func() *mqPage { return newMqPage(w, at, mqState{}) })
	if tenant != "" && tenant != page.tenant {
		page.openTenant(tenant)
	}
	return page
}

func newMqPage(w *workspace, at target, state mqState) *mqPage {
	page := &mqPage{serverPage: w.serverPage(at), side: state.Side, tenant: state.Tenant, namespace: state.Namespace, topic: state.Topic, subscription: state.Subscription}
	look := page.look()
	page.can = look.usualAbilities()
	if page.namespace == "" {
		page.namespace = page.firstNamespace()
	}
	if page.side == "" {
		page.side = mqTenantsSide
	}
	page.side = page.offered(page.side)
	return page
}

func (p *mqPage) look() mqLook {
	connection := p.workspace.connection(p.at.ConnectionID)
	if connection == nil {
		return p.looked
	}
	if stored := connection.DriverProfile + connection.Mq; p.stored != stored {
		p.stored, p.looked = stored, connection.mqLook()
	}
	return p.looked
}

func (p *mqPage) is(system string) bool { return p.look().System == system }

// firstNamespace is the one a page starts in. RabbitMQ has its virtual hosts for that.
func (p *mqPage) firstNamespace() string {
	switch look := p.look(); {
	case look.flat():
		return mqFlatPlace
	case look.System == rabbitQueue:
		return firstText(look.VirtualHost, "/")
	}
	return ""
}

// where is the namespace the page is in. It is not whole while the user has not chosen one.
func (p *mqPage) where() mqPlace {
	tenant := p.tenant
	switch look := p.look(); {
	case look.flat():
		tenant = mqFlatPlace
	case look.System == rabbitQueue:
		tenant = rabbitTenant
	}
	return mqPlace{tenant, p.namespace}
}

func (l mqPlace) whole() bool { return l.Tenant != "" && l.Namespace != "" }

// ref names a topic for the server. One of a list of all virtual hosts has its own.
func (p *mqPage) ref(topic *mqTopic) mqTopicRef {
	place := p.where()
	place.Namespace = firstText(topic.Namespace, place.Namespace)
	return mqTopicRef{mqPlace: place, Topic: topic.Short, Persistent: topic.Persistent, Partitioned: &topic.Partitioned}
}

func (p *mqPage) readOnly() bool { return p.workspace.readOnlyNow(p.at.ConnectionID) }

func (*mqPage) kind() tabKind { return mqKind }

func (p *mqPage) icon() (gfx.Icon, gfx.Color) {
	if icon := logo(p.look().System, true); icon != nil {
		return *icon, ink
	}
	return lucide.Database, mutedInk
}

func (p *mqPage) baseTitle() string {
	return firstText(p.title, p.workspace.connectionName(p.at.ConnectionID)+" Admin")
}

func (p *mqPage) load() {
	p.asked = true
	p.connect()
	if p.is(rabbitQueue) {
		p.loadHosts()
	}
	p.show(p.side)
}

func (p *mqPage) closed() { p.asking.turn++ }

// mqState is what comes back with the tab. The names are those of the web client.
type mqState struct {
	Side         mqSide   `json:"activeTab,omitempty"`
	Tenant       string   `json:"selectedTenant,omitempty"`
	Namespace    string   `json:"selectedNamespace,omitempty"`
	Topic        *mqTopic `json:"selectedTopic,omitempty"`
	Subscription string   `json:"selectedSubscriptionName,omitempty"`
}

func (p *mqPage) snapshot() savedTab {
	state := mqState{Side: p.side, Tenant: p.tenant, Namespace: p.namespace, Subscription: p.subscription}
	if t := p.topic; t != nil {
		state.Topic = &mqTopic{Name: t.Name, Short: t.Short, Partitioned: t.Partitioned, Persistent: t.Persistent, Namespace: t.Namespace}
	}
	text, _ := json.Marshal(state)
	return savedTab{State: text}
}

func (w *workspace) reopenMq(saved savedTab) tabPage {
	var state mqState
	_ = json.Unmarshal(saved.State, &state) // the first tab is as good
	return newMqPage(w, saved.place(), state)
}

// Viva runs what ui.After gets only in a paint that delivers a click or a pointer. A choice
// that is made with the keys, or a pause that is over, has to ask the server at once.

// mqRequest is a question to the server, of which only the last answer counts.
type mqRequest struct {
	turn    int
	busy    bool
	done    bool // it was answered once
	failure string
}

// mqRead asks a method of mq.rs and hands over what it answers. fields has the parameters
// besides the connection.
func mqRead[T any](p *mqPage, request *mqRequest, method string, fields map[string]any, keep func(T)) {
	mqAsk(p.workspace, p.at.ConnectionID, request, method, fields, keep)
}

func mqAsk[T any](w *workspace, connection string, request *mqRequest, method string, fields map[string]any, keep func(T)) {
	request.turn++
	request.busy, request.failure = true, ""
	turn := request.turn
	parameters := map[string]any{"connectionId": connection}
	for name, value := range fields {
		parameters[name] = value
	}
	w.background.run(func() func() {
		var answer T
		err := w.core.call(method, parameters, &answer)
		return func() {
			if request.turn != turn {
				return
			}
			if request.busy = false; err != nil {
				request.failure = err.Error()
				return
			}
			request.done = true
			keep(answer)
		}
	})
}

// write makes a change and calls done after it.
func (p *mqPage) write(request *mqRequest, method string, fields map[string]any, done func()) {
	mqRead(p, request, method, fields, func(any) { done() })
}

// connect asks what the server is and can do.
func (p *mqPage) connect() {
	mqRead(p, &p.asking, "mq.info", nil, func(info *mqInfo) {
		p.info = info
		p.workspace.noteQueried(p.at.ConnectionID)
		p.can = p.look().usualAbilities()
		_ = json.Unmarshal(info.Abilities, &p.can)
		p.limitProxy()
		if side := p.offered(p.side); side != p.side {
			p.show(side)
		}
	})
}

// sides are the tabs the server has something for.
func (p *mqPage) sides() []mqSide {
	look, can := p.look(), &p.can
	var sides []mqSide
	add := func(on bool, side mqSide) {
		if on {
			sides = append(sides, side)
		}
	}
	if look.System == rocketQueue {
		add(can.BrokerAdmin, mqBrokerSide)
		add(can.ListTopics, mqTopicsSide)
		add(can.Subscriptions, mqSubscriptionsSide)
		add(can.ProducerListing, mqProducersSide)
		add(can.MessageQuery || can.SendMessage, mqMessagesSide)
		add(can.MessageTrace, mqTraceSide)
		add(can.Permissions, mqPermissionsSide)
		return sides
	}
	kafka := look.System == kafkaQueue
	add(can.Tenants, mqTenantsSide)
	add(can.Namespaces, mqNamespacesSide)
	add(true, mqTopicsSide)
	add(can.Subscriptions, mqSubscriptionsSide)
	add(can.Subscriptions && kafka, mqGroupsSide)
	add(true, mqMonitoringSide)
	add(true, mqClientsSide)
	add(can.SendMessage || kafka && can.PeekMessages, mqMessagesSide)
	add(true, mqBrokerSide)
	add(can.RateLimits || can.BacklogQuota || can.Retention || can.Policies, mqPoliciesSide)
	add(can.Permissions || can.UserPermissions, mqPermissionsSide)
	add(can.RawAPI, mqRawSide)
	return sides
}

// offered is a tab, or the first one when the server has nothing for that.
func (p *mqPage) offered(side mqSide) mqSide {
	sides := p.sides()
	switch {
	case slices.Contains(sides, side):
		return side
	case side == mqTenantsSide && p.look().System != pulsarQueue && slices.Contains(sides, mqTopicsSide):
		return mqTopicsSide // where the systems without tenants start
	case len(sides) > 0:
		return sides[0]
	}
	return mqMessagesSide
}

// limitProxy takes away what the proxy of RocketMQ does not do. It only takes messages.
func (p *mqPage) limitProxy() {
	look := p.look()
	if look.System != rocketQueue || !look.Proxied {
		return
	}
	if !look.Managed {
		p.can = mqAbilities{SendMessage: p.can.SendMessage}
		return
	}
	p.can.PeekMessages, p.can.MessageQuery, p.can.MessageTrace, p.can.PartitionedTopics = false, false, false, false
}

// show goes to a tab, which reads what it shows.
func (p *mqPage) show(side mqSide) {
	p.side = p.offered(side)
	p.panel = p.makePanel()
	if p.panel != nil {
		p.panel.load()
	}
}

func (p *mqPage) makePanel() mqPanel {
	rabbit, rocket := p.is(rabbitQueue), p.is(rocketQueue)
	switch p.side {
	case mqTenantsSide:
		return newPulsarTenants(p)
	case mqNamespacesSide:
		return newMqNamespaces(p)
	case mqTopicsSide:
		return newMqTopics(p)
	case mqSubscriptionsSide:
		if rocket {
			return newRocketGroups(p)
		}
		return newMqSubscriptions(p)
	case mqGroupsSide:
		return newKafkaGroups(p)
	case mqMonitoringSide:
		if rabbit && p.can.ClusterMonitoring {
			return newRabbitMonitor(p)
		}
		return newMqMonitor(p)
	case mqClientsSide:
		if rabbit && p.can.ClientConnections {
			return newRabbitClients(p)
		}
		return newMqClients(p)
	case mqMessagesSide:
		switch {
		case rocket && !p.look().Proxied: // the proxy only takes messages
			return newRocketMessages(p, false)
		case !p.is(kafkaQueue):
			return newMqMessagePage(p)
		}
		return newKafkaMessages(p)
	case mqBrokerSide:
		return newMqBrokers(p)
	case mqRawSide:
		return newMqRaw(p)
	case mqProducersSide:
		return newRocketProducers(p)
	case mqTraceSide:
		return newRocketMessages(p, true)
	case mqPoliciesSide:
		if rabbit && p.can.Policies {
			return newRabbitPolicies(p)
		}
		return newMqPolicies(p)
	case mqPermissionsSide:
		if rabbit && p.can.UserPermissions {
			return newRabbitUsers(p)
		}
		return newMqPermissions(p)
	}
	return nil
}

// openTenant goes to what a tenant has.
func (p *mqPage) openTenant(tenant string) {
	if p.look().System != pulsarQueue {
		return
	}
	p.tenant, p.namespace, p.topic, p.subscription = tenant, "", nil, ""
	p.goTo(mqNamespacesSide)
}

// goTo is show, once the page has been seen.
func (p *mqPage) goTo(side mqSide) {
	if p.side = p.offered(side); p.asked {
		p.show(side)
	}
}

// openTopic goes to what is known about a topic.
func (p *mqPage) openTopic(topic mqTopic) {
	p.topic, p.subscription = &topic, ""
	side := mqSubscriptionsSide
	switch p.look().System {
	case kafkaQueue:
		side = mqMonitoringSide
	case rabbitQueue:
		side = mqMessagesSide
	}
	p.goTo(side)
}

func (p *mqPage) declare() {
	if !p.asked {
		p.load()
	}
	ui.Key("message queue")
	ui.Column().Fill().Background(paper).Draw(func(d *ui.DrawContext) { p.area = d.Rect }).Children(func() {
		p.declareHead()
		p.declareSides()
		ui.Key(string(p.side))
		ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
			if p.panel != nil {
				p.panel.declare()
			} else if len(p.sides()) == 0 {
				mqNotice(tr("This connection does not support Proxy message sending. Check the agent version and messaging channel status."))
			}
		})
	})
	p.newNamespace.declare(p)
	p.declareSending()
	p.confirm.declare(p)
}

// declareHead tells where the user is, from the server to the topic.
func (p *mqPage) declareHead() {
	ui.Row().FillWidth().Height(37).Shrink(0).PadX(16).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.3)).DrawOver(drawLowerEdge).Children(func() {
		look := p.look()
		name := strings.ToUpper(look.System)
		if look.System == rocketQueue {
			name = firstText(p.cluster(), name)
		}
		if p.info != nil {
			name = strings.TrimSpace(name + " " + p.info.Version)
		}
		ui.Text(name).FontSize(14).Weight(gfx.WeightSemibold).Color(primaryInk).Shrink(0)
		step := func(name, about string, act func()) {
			if name == "" {
				return
			}
			ui.Key(about)
			ui.Text("›").FontSize(14).Color(mutedInk).MarginSides(0, 8, 0, 8).Shrink(0)
			button := ui.ButtonBase(name).Hit(ui.ID(), about).PadX(4).PadY(2).Radius(4).MinWidth(0).Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(about)
			button.Children(func() { ui.Text(name).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis() })
			if button.Clicked() {
				ui.After(act)
			}
		}
		if look.System == pulsarQueue {
			step(p.tenant, tr("View tenant"), func() {
				p.namespace, p.topic, p.subscription = "", nil, ""
				p.goTo(mqTenantsSide)
			})
		}
		if !look.flat() {
			namespace := p.namespace
			if namespace == rabbitAllHosts {
				namespace = tr("All namespaces")
			}
			step(namespace, tr("View namespace"), func() {
				p.topic, p.subscription = nil, ""
				p.goTo(mqNamespacesSide)
			})
		}
		if p.topic != nil {
			step(p.topic.Short, tr("View topic"), func() {
				p.subscription = ""
				p.goTo(mqTopicsSide)
			})
		}
		ui.Spacer()
		if p.asking.failure != "" {
			ui.Text(onOneLine(p.asking.failure)).FontSize(13).Color(danger).MinWidth(0).MarginSides(0, 8, 0, 12).Ellipsis().EllipsisTooltip(true)
		}
		word := func(text string, tint gfx.Color) {
			ui.Row().Height(22).Shrink(0).MarginLeft(8).PadX(8).Radius(4).Border(1, tint.WithAlpha(0.6)).Items(ui.Center).Children(func() {
				ui.Text(text).FontSize(12).Weight(gfx.WeightMedium).Color(tint)
			})
		}
		if p.workspace.mqProduction(p.at) {
			word("PROD", productionInk)
		}
		if p.readOnly() {
			word(tr("Read-only"), warningInk)
		}
	})
}

// cluster is the name RocketMQ has for the servers that work together.
func (p *mqPage) cluster() string {
	if p.info != nil {
		if names, _ := p.info.Extra["clusters"].([]any); len(names) > 0 {
			if name, _ := names[0].(string); name != "" {
				return name
			}
		}
	}
	return p.look().Cluster
}

func (p *mqPage) declareSides() {
	ui.Row().FillWidth().Height(41).Shrink(0).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.3)).DrawOver(drawLowerEdge).Children(func() {
		ui.Scroll().Sideways().Basis(0).Grow(1).FillHeight().WheelSideways().Row().Children(func() {
			for _, side := range p.sides() {
				ui.Key(string(side))
				name, chosen := tr(mqSideNames[side]), p.side == side
				if p.is(rocketQueue) {
					switch side {
					case mqBrokerSide:
						name = tr("Cluster")
					case mqSubscriptionsSide:
						name = tr("Consumers")
					case mqPermissionsSide:
						name = tr("ACL")
					}
				}
				now := p.side
				button := ui.TabBase(&now, side, name).FillHeight().Shrink(0).PadX(20).Items(ui.Center).Focus(focusLook())
				tint := mutedInk
				if chosen {
					tint = primaryInk
					button.Background(paper)
				} else if button.State().Hovered {
					tint = ink
					button.Background(muted)
				}
				button.DrawOver(func(d *ui.DrawContext) {
					if chosen {
						d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y + d.Rect.Height - 2, Width: d.Rect.Width, Height: 2}, primaryInk)
					}
				})
				button.Children(func() { ui.Text(name).FontSize(14).Weight(gfx.WeightMedium).Color(tint) })
				if button.Clicked() {
					ui.After(func() { p.show(side) })
				}
			}
		})
		if p.is(rabbitQueue) {
			p.declareHosts()
		}
	})
}

// The parts the panels are made of.

// mqBar is the band with the title of a panel.
func mqBar(title string, body func()) {
	ui.Row().FillWidth().Height(53).Shrink(0).PadX(16).Gap(12).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		if title != "" {
			ui.Text(tr(title)).FontSize(16).Weight(gfx.WeightSemibold).Color(ink).Shrink(0)
		}
		body()
	})
}

// mqRefresh is the button that reads again.
func mqRefresh(request *mqRequest, load func()) {
	label := "Refresh"
	if request.busy {
		label = "Refreshing..."
	}
	if enabled(pageButton(label, nil, outlineButton), !request.busy).Clicked() {
		ui.After(load)
	}
}

// mqNotice says in the middle of a panel why it has nothing to show.
func mqNotice(text string) {
	ui.Row().FillWidth().Basis(0).Grow(1).MinHeight(80).Pad(24).Center().Children(func() {
		ui.Wrap(text).FontSize(14).Color(mutedInk).TextCenter()
	})
}

func mqFailure(text string) {
	ui.Row().FillWidth().Shrink(0).PadX(16).PadY(8).Children(func() {
		ui.Scroll().FillWidth().MaxHeight(160).Radius(6).Border(1, danger.WithAlpha(0.3)).Background(danger.WithAlpha(0.05)).Children(func() {
			ui.Wrap(text).FontSize(13).LineHeight(18).Color(danger).FillWidth().PadX(12).PadY(8).OverflowWrap(ui.OverflowWrapAnywhere)
		})
	})
}

// mqField is a part of a form: what is asked for above the field.
func mqField(label string, field func()) {
	ui.Column().FillWidth().Gap(6).Children(func() {
		ui.Text(label).FontSize(13).Weight(gfx.WeightMedium).Color(ink)
		field()
	})
}

func mqHint(text string) {
	ui.Wrap(text).FontSize(12).LineHeight(18).Color(mutedInk).FillWidth()
}

func mqProblem(text string) {
	if text != "" {
		ui.Wrap(text).FontSize(13).LineHeight(18).Color(danger).FillWidth().OverflowWrap(ui.OverflowWrapAnywhere)
	}
}

// mqCheck is a check box with its name.
func mqCheck(on *bool, label string) ui.Box { return mqNamedCheck(on, tr(label)) }

// mqNamedCheck is one for something that has a name and not a text.
func mqNamedCheck(on *bool, name string) ui.Box {
	var box ui.Box
	ui.Row().Gap(6).Shrink(0).Items(ui.Center).Children(func() {
		box = ui.Checkbox(on, name).Size(14, 14).Shrink(0)
		ui.Text(name).FontSize(13).Color(ink).LabelFor(box.N().ID)
	})
	return box
}

// mqQuestion asks before something is taken away (DangerConfirmDialog.vue). It stays open
// until that is done, and tells why it failed.
type mqQuestion struct {
	open           bool
	title, message string
	request        mqRequest
	act            func(done func())
}

// ask asks about a change that cannot be undone, and then makes it. On a production
// connection the question about that takes its place, so that there is one and not two.
func (p *mqPage) ask(title, message, operation, method string, fields map[string]any, done func()) {
	q := &p.confirm
	q.title, q.message, q.request = title, message, mqRequest{turn: q.request.turn + 1}
	act := func(then func()) {
		p.write(&q.request, method, fields, func() {
			then()
			done()
		})
	}
	q.act = act
	if p.workspace.mqProduction(p.at) || p.readOnly() {
		p.workspace.guardMq(p.at, operation, func() {
			q.open = true // it shows that the change is under way, and why it fails
			act(func() { q.open = false })
		})
		return
	}
	q.open = true
}

func (q *mqQuestion) declare(p *mqPage) {
	if !q.open {
		return
	}
	cancelled, agreed := false, false
	cancelID := dialogPart("queue question", "cancel")
	dismissed, closed := dialog{name: "queue question", title: tr(q.title), icon: &lucide.TriangleAlert, danger: true, width: 480, focus: cancelID}.declare(func() {
		ui.Column().FillWidth().PadY(16).Gap(12).Children(func() {
			ui.Wrap(q.message).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth().OverflowWrap(ui.OverflowWrapAnywhere)
			mqProblem(q.request.failure)
		})
	}, func() {
		ui.Spacer()
		if q.request.busy {
			ui.Spinner().Size(16, 16)
		}
		cancelled = textButton("Cancel", outlineButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		agreed = enabled(textButton(q.title, dangerButton, nil), !q.request.busy).Clicked()
	})
	if agreed {
		ui.After(func() { q.act(func() { q.open = false }) })
	}
	if cancelled || dismissed || closed {
		q.open = false
	}
}
