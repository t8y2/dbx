package main

import (
	"encoding/json"
	"errors"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// nacosSettings are what only a Nacos connection has, in its external_config.
type nacosSettings struct {
	Implementation string     `json:"implementation"`
	Version        string     `json:"versionMode,omitempty"`
	Plane          string     `json:"apiPlane,omitempty"`
	Address        string     `json:"serverAddr"`
	Context        string     `json:"contextPath,omitempty"`
	Console        string     `json:"consoleUrl,omitempty"`
	Managed        []string   `json:"managedNamespaces,omitempty"`
	Discovery      string     `json:"namespaceDiscovery,omitempty"`
	RNacosConsole  string     `json:"rnacosConsoleAddr,omitempty"`
	RNacosHistory  *bool      `json:"rnacosHistoryEnabled,omitempty"`
	ConsoleLogin   *nacosAuth `json:"rnacosConsoleAuth,omitempty"`
	Login          *nacosAuth `json:"auth,omitempty"`
	SkipsTLS       bool       `json:"tlsSkipVerify,omitempty"`
	Metrics        string     `json:"metricsMode,omitempty"`
	MetricsURL     string     `json:"metricsUrl,omitempty"`
	PageSize       int        `json:"pageSize,omitempty"`
	Group          string     `json:"defaultConfigGroup,omitempty"`
}

type nacosAuth struct {
	Kind     string `json:"kind"`
	Username string `json:"username,omitempty"`
	Password string `json:"password,omitempty"`
}

const (
	noLogin       = "none"
	passwordLogin = "usernamePassword"
	sameLogin     = "inherit" // of the console of r-nacos, as that of the server
	manually      = "manual"
	automatically = "automatic"
	customMetrics = "custom"
	rNacos        = "rnacos"
	consolePlane  = "console"
	adminPlane    = "admin"
)

func (k *connectionKind) isNacos() bool { return k.isType("nacos") }

// nacos are the settings of a connection to Nacos as the form shows them.
func (c *connectionConfig) nacos() (s nacosSettings) {
	_ = json.Unmarshal(c.External, &s) // a new connection has none
	if s.Implementation == "" {
		s.Implementation = "nacos"
		if s.RNacosConsole != "" {
			s.Implementation = rNacos
		}
	}
	if s.Version != "v3" {
		s.Version = "v2"
	}
	if s.Plane == "" || s.Version != "v3" {
		s.Plane = adminPlane
	}
	if s.Login == nil {
		s.Login = &nacosAuth{Kind: noLogin}
	}
	if s.ConsoleLogin == nil {
		s.ConsoleLogin = &nacosAuth{Kind: sameLogin}
	}
	if s.RNacosHistory == nil {
		on := s.RNacosConsole != ""
		s.RNacosHistory = &on
	}
	s.Metrics, s.Discovery = firstText(s.Metrics, "auto"), firstText(s.Discovery, automatically)
	if s.PageSize <= 0 {
		s.PageSize = 20
	}
	return s
}

// keepNacos takes the settings as they were typed. The address is also where the
// connection goes.
func (c *connectionConfig) keepNacos(s nacosSettings) {
	c.External, _ = json.Marshal(s)
	c.Host = s.Address
}

func (s *nacosSettings) isConsole() bool {
	return s.Implementation != rNacos && s.Version == "v3" && s.Plane == consolePlane
}

func (s *nacosSettings) isAdmin() bool {
	return s.Implementation != rNacos && s.Version == "v3" && s.Plane == adminPlane
}

// webAddress is an address for HTTP without a login in it, or nil.
func webAddress(text string) *url.URL {
	address, err := url.Parse(strings.TrimSpace(text))
	if err != nil || address.Host == "" || address.User != nil || address.Scheme != "http" && address.Scheme != "https" {
		return nil
	}
	return address
}

var (
	// nacosPages are what a browser shows behind the address of the console of Nacos 3.
	nacosPages     = regexp.MustCompile(`(?i)/(?:next(?:/index\.html)?|index\.html)$`)
	rnacosPages    = regexp.MustCompile(`(?i)/rnacos$`)
	nacosPath      = regexp.MustCompile(`(?i)/nacos$`)
	namespaceBreak = regexp.MustCompile(`[\n,，]+`)
)

// split takes the path of what was pasted as the address apart from the server
// (normalizeNacosEndpoint).
func (s *nacosSettings) split() error {
	address, err := url.Parse(strings.TrimSpace(s.Address))
	switch {
	case strings.TrimSpace(s.Address) == "":
		return errors.New(tr("Nacos management address is required"))
	case err != nil || address.Host == "" || address.Scheme == "":
		return errors.New("Nacos address must be a valid absolute URL")
	case address.User != nil:
		return errors.New("Nacos address must not contain embedded credentials")
	}
	path, given := strings.TrimRight(address.Path, "/"), strings.TrimSpace(s.Context)
	switch {
	case s.Implementation == rNacos:
		if rnacosPages.MatchString(path) || address.Port() == "10848" {
			return errors.New(tr("The r-nacos primary address must use the Nacos-compatible API, not the independent console URL."))
		}
		if !nacosPath.MatchString(path) {
			path = firstText(given, "/nacos")
		}
	case s.Version == "v3" || nacosPages.MatchString(path):
		usual := "/nacos"
		if s.Plane == consolePlane {
			usual = ""
		}
		path = firstText(nacosPages.ReplaceAllString(path, ""), given, usual)
	case path == "":
		path = firstText(given, "/nacos")
	}
	if s.Context = ""; path != "" {
		s.Context = "/" + strings.Trim(path, "/")
	}
	s.Address = address.Scheme + "://" + address.Host
	return nil
}

// completeNacos checks the settings and brings them into the form they are stored in.
func (c *connectionConfig) completeNacos() error {
	if c.DatabaseType != "nacos" {
		return nil
	}
	s := c.nacos()
	if err := s.split(); err != nil {
		return err
	}
	admin := s.isAdmin()
	if s.Implementation == rNacos {
		s.Version, s.Plane = "", ""
		if s.RNacosConsole = strings.TrimSpace(s.RNacosConsole); *s.RNacosHistory && s.RNacosConsole == "" {
			return errors.New(tr("r-nacos configuration history requires a console URL."))
		}
	} else {
		s.RNacosConsole, s.RNacosHistory = "", nil
		if s.Version != "v3" {
			s.Plane = ""
		}
	}
	if s.Discovery != manually && (s.Implementation == rNacos || s.Login.Kind != passwordLogin) {
		s.Managed = nil
	}
	if !admin {
		s.Console = ""
	} else if s.Console = strings.TrimSpace(s.Console); s.Console != "" {
		address := webAddress(s.Console)
		if address == nil {
			return errors.New(tr("Nacos Web Console URL must be a valid HTTP or HTTPS URL without embedded credentials."))
		}
		s.Console = strings.TrimSuffix(address.String(), "/")
	}
	if s.Metrics != customMetrics {
		s.MetricsURL = ""
	} else if s.MetricsURL = strings.TrimSpace(s.MetricsURL); metricsProblem(s.MetricsURL) != "" {
		return errors.New(metricsProblem(s.MetricsURL))
	}
	if s.Login.Kind == passwordLogin {
		if s.Login.Username = strings.TrimSpace(s.Login.Username); s.Login.Username == "" {
			return errors.New(tr("Nacos username is required"))
		}
	} else {
		s.Login = &nacosAuth{Kind: noLogin}
	}
	switch {
	case s.RNacosConsole == "":
		s.ConsoleLogin = nil
	case s.ConsoleLogin.Kind == sameLogin:
		if s.Login.Kind != passwordLogin {
			return errors.New(tr("Primary authentication is None; configure separate console credentials."))
		}
		s.ConsoleLogin = &nacosAuth{Kind: sameLogin}
	default:
		if s.ConsoleLogin.Username = strings.TrimSpace(s.ConsoleLogin.Username); s.ConsoleLogin.Username == "" {
			return errors.New(tr("r-nacos console username is required"))
		}
	}
	s.Group = strings.TrimSpace(s.Group)
	s.PageSize = min(s.PageSize, 500)
	c.keepNacos(s)
	address, err := url.Parse(s.Address)
	if err != nil {
		return err
	}
	c.Host, c.SSL, c.Port = address.Hostname(), address.Scheme == "https", 8848
	if port, err := strconv.Atoi(address.Port()); err == nil {
		c.Port = port
	} else if c.SSL {
		c.Port = 443
	}
	c.Username, c.Password = s.Login.Username, s.Login.Password
	c.Database, c.ConnectionString, c.URLParams = "", "", ""
	return nil
}

func metricsProblem(text string) string {
	if webAddress(text) == nil || strings.Contains(text, "#") {
		return tr("Enter an absolute HTTP or HTTPS Prometheus metrics URL without credentials or a fragment.")
	}
	return ""
}

// framed is a part of the form with an edge around it.
func framed(title, about string, content func()) {
	ui.Key(title)
	ui.Column().FillWidth().Shrink(0).Radius(8).Border(1, hairline).Pad(16).Gap(16).Children(func() {
		if about != "" {
			ui.Column().FillWidth().Gap(2).Children(func() {
				sectionTitle(title)
				hint(tr(about))
			})
		}
		content()
	})
}

// pickOne are a few choices beside each other of which one is taken.
func pickOne(value *string, labels words, usable func(value string) bool) {
	ui.Row().FillWidth().Height(36).Pad(2).Gap(4).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		for _, option := range labels {
			ui.Key(option.value)
			button := ui.ButtonBase(tr(option.text)).Basis(0).Grow(1).FillHeight().Center().Radius(5).Focus(focusLook())
			tint := ink
			if *value == option.value {
				button.Background(primaryInk)
				tint = onPrimary
			} else {
				button.Hover(ui.Look{}.Background(muted))
			}
			button.Children(func() { ui.Text(tr(option.text)).FontSize(14).Weight(gfx.WeightMedium).Color(tint).Ellipsis() })
			if enabled(button, usable == nil || usable(option.value)).Clicked() {
				*value = option.value
				ui.Canvas().RequestFrame()
			}
		}
	})
}

// labelledField is a field with its name over it and a hint below.
func labelledField(value *string, label, placeholder, about string) ui.Box {
	var field ui.Box
	ui.Key(label)
	ui.Column().FillWidth().Gap(6).Children(func() {
		sectionTitle(label)
		field = ui.TextField(value, tr(label), tr(placeholder)).FillWidth()
		if about != "" {
			hint(tr(about))
		}
	})
	return field
}

// declareNacos is the form between the color and the notes.
func (d *connectionDialog) declareNacos() {
	s := d.config.nacos()
	framed("Connection plan", "Choose the service implementation and API version.", func() {
		plan := s.Version
		if s.Implementation == rNacos {
			plan = rNacos
		}
		ui.Row().FillWidth().Gap(8).Children(func() {
			for _, option := range [][2]string{{"v2", "Nacos 2.x"}, {"v3", "Nacos 3.x"}, {rNacos, "r-nacos"}} {
				card := ui.ButtonBase(tr(option[1])).Basis(0).Grow(1).Height(40).PadX(12).Radius(6).Border(1, hairline).Items(ui.Center).Justify(ui.Start).Focus(focusLook())
				if plan == option[0] {
					card.Border(1, primaryInk).Background(primaryInk.WithAlpha(0.05))
				} else {
					card.Hover(ui.Look{}.Background(muted))
				}
				card.Children(func() { ui.Text(tr(option[1])).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis() })
				if card.Clicked() && plan != option[0] {
					if s.Implementation = "nacos"; option[0] == rNacos {
						s.Implementation = rNacos
					} else {
						s.Version, s.RNacosHistory = option[0], new(bool)
					}
				}
			}
		})
	})
	framed("Service address", "", func() {
		if s.Implementation != rNacos && s.Version == "v3" {
			ui.Column().FillWidth().Gap(6).Children(func() {
				sectionTitle("Nacos 3 API")
				ui.Row().FillWidth().Gap(8).Children(func() {
					for _, option := range [][3]string{{adminPlane, "Admin API", "Recommended · full management"}, {consolePlane, "Console API", "Restricted · works with console-only access"}} {
						if optionCard(option[1], tr(option[2]), nil, s.Plane == option[0]).Clicked() && s.Plane != option[0] {
							// The console is at the root of its server, and not below /nacos.
							if s.Plane = option[0]; s.Plane == consolePlane && strings.EqualFold(strings.Trim(strings.TrimSpace(s.Context), "/"), "nacos") {
								s.Context = ""
							}
						}
					}
				})
			})
		}
		example, about := "http://127.0.0.1:8848/nacos", "Enter the service address. The default port is 8848, for example http://host:8848/nacos."
		if s.isConsole() {
			example, about = "http://127.0.0.1:8080", "Enter the Console API address. The default port is 8080, for example http://host:8080."
		}
		labelledField(&s.Address, "Service address", example, about)
		if address := webAddress(s.Address); address != nil && s.isAdmin() && address.Port() == "8080" {
			caution("8080 is the default Nacos 3 Web Console port. Use the Server / Admin API address on port 8848 for service management, for example http://127.0.0.1:8848/nacos.")
		} else if address != nil && s.isConsole() && address.Port() == "8848" {
			caution("8848 is normally the Admin API port. For Console API mode, use the Console address, normally http://127.0.0.1:8080.")
		}
	})
	framed("Authentication", "These credentials are used for connection tests and daily management.", func() {
		pickOne(&s.Login.Kind, words{{noLogin, "None"}, {passwordLogin, "Username / password"}}, nil)
		if s.Login.Kind != passwordLogin {
			s.Login.Username = "nacos" // the usual one, once it is asked for
			return
		}
		ui.Row().FillWidth().Gap(16).Children(func() {
			ui.Column().Basis(0).Grow(1).Gap(6).Children(func() {
				sectionTitle("User")
				lineField(&s.Login.Username, "User", "nacos")
			})
			ui.Column().Basis(0).Grow(1).Gap(6).Children(func() {
				sectionTitle("Password")
				d.secret(&s.Login.Password, "Password", "")
			})
		})
		d.declareSavePassword()
		if s.isAdmin() {
			hint(tr("Nacos 3 Admin APIs normally require an administrator account. Use the Console API plane for a restricted account and its namespace access scope."))
		} else if s.Implementation == rNacos {
			hint(tr("r-nacos derives namespace access from the current user's namespace privileges when its console profile is available."))
		}
	})
	ui.Row().FillWidth().Shrink(0).PadX(16).PadY(12).Gap(12).Items(ui.Center).Radius(8).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		ui.Icon(lucide.CircleQuestionMark).Size(16, 16).Shrink(0).Color(mutedInk)
		ui.Column().Basis(0).Grow(1).Gap(2).Children(func() {
			sectionTitle("More connection options are available on the Advanced tab.")
			hint(tr("Configure Prometheus metrics, page size, TLS verification, and r-nacos extensions there."))
		})
		if compactButton("Go to Advanced", nil).Clicked() {
			d.tab = advancedTab
			ui.Canvas().RequestFrame()
		}
	})
	d.config.keepNacos(s)
}

var metricModes = words{{"auto", "Auto detect"}, {"disabled", "Disabled"}, {customMetrics, "Custom URL"}}

// declareNacosAdvanced are the settings that a usual server does not need.
func (d *connectionDialog) declareNacosAdvanced() {
	s := d.config.nacos()
	line := func() { ui.Slot().FillWidth().Height(1).Shrink(0).Background(hairline) }
	framed("Nacos advanced connection options", "These settings have safe defaults and usually only need adjustment for custom deployments, metrics, or r-nacos extensions.", func() {
		labelledField(&s.Context, "Context Path", "Leave empty or /nacos", "Leave empty to use the selected profile default. Enter / to explicitly use the server root, or provide a reverse-proxy prefix such as /nacos.")
		ui.Column().FillWidth().Gap(6).Children(func() {
			sectionTitle("Page Size")
			d.number("nacos page", "Page Size", &s.PageSize).FillWidth()
			hint(tr("Used for configuration and service lists; 1–500 items per page."))
		})
		labelledField(&s.Group, "Default Configuration Group", "", "New namespace tabs initially show only this group. Leave blank to show all groups.")
		if s.isAdmin() {
			line()
			labelledField(&s.Console, "Nacos Web Console URL", "http://127.0.0.1:8080", "Optional. Opens the Nacos console in your browser. Nacos 3 requires its separate web-console address; the browser needs direct access and does not reuse DBX tunnels or API authentication.")
		}
		line()
		beside("Prometheus metrics", "Query metrics from the service address automatically; choose a custom URL when the metrics endpoint differs.", func() {
			var box ui.Box
			s.Metrics, box = choose("Prometheus metrics", s.Metrics, metricModes.options())
			box.Width(180)
		})
		if s.Metrics == customMetrics {
			labelledField(&s.MetricsURL, "Metrics URL", "http://127.0.0.1:8848/nacos/actuator/prometheus", "")
			if problem := metricsProblem(s.MetricsURL); problem != "" {
				ui.Wrap(problem).FontSize(12).Color(danger).FillWidth()
			}
		}
		if s.Implementation == rNacos {
			line()
			d.declareRNacosConsole(&s)
		}
		line()
		beside("TLS", "Enable only for a trusted self-signed HTTPS certificate.", func() {
			ui.Checkbox(&s.SkipsTLS, tr("Skip certificate verification")).FontSize(14).Gap(8).Changed()
		})
	})
	d.config.keepNacos(s)
}

// beside is a setting with its control at the end of the line.
func beside(title, about string, control func()) {
	ui.Key(title)
	ui.Row().FillWidth().Gap(16).Items(ui.Center).Children(func() {
		ui.Column().Basis(0).Grow(1).Gap(4).Children(func() {
			sectionTitle(title)
			hint(tr(about))
		})
		ui.Row().Shrink(0).Gap(8).Items(ui.Center).Children(control)
	})
}

func (d *connectionDialog) declareRNacosConsole(s *nacosSettings) {
	beside("r-nacos console features", "The console address and credentials enable user management, configuration details, and disabled-instance management. Configuration history is controlled separately below.", func() {
		ui.Text(tr("Config history")).FontSize(14).Color(mutedInk)
		settingSwitch("Config history", s.RNacosHistory, 32, 18).Changed() // asked for, *on has the answer at once
	})
	labelledField(&s.RNacosConsole, "r-nacos Console URL", "http://127.0.0.1:10848", "Usually http://host:10848. Required for r-nacos user management and other console features.")
	if strings.TrimSpace(s.RNacosConsole) == "" {
		return
	}
	ui.Column().FillWidth().Gap(6).Children(func() {
		sectionTitle("Console authentication")
		pickOne(&s.ConsoleLogin.Kind, words{{sameLogin, "Use primary credentials"}, {passwordLogin, "Separate credentials"}}, func(kind string) bool {
			return kind != sameLogin || s.Login.Kind == passwordLogin
		})
		if s.ConsoleLogin.Kind == sameLogin && s.Login.Kind != passwordLogin {
			ui.Wrap(tr("Primary authentication is None; use separate console credentials.")).FontSize(12).Color(danger).FillWidth()
		}
	})
	if s.ConsoleLogin.Kind != passwordLogin {
		return
	}
	ui.Row().FillWidth().Gap(16).Children(func() {
		ui.Column().Basis(0).Grow(1).Gap(6).Children(func() {
			sectionTitle("Console user")
			lineField(&s.ConsoleLogin.Username, "Console user", "")
		})
		ui.Column().Basis(0).Grow(1).Gap(6).Children(func() {
			sectionTitle("Console password")
			d.secret(&s.ConsoleLogin.Password, "Console password", "")
		})
	})
}

// scopePicker chooses in the form which namespaces a connection is for: those found on
// the server, or ones that are typed because the user may not list them.
type scopePicker struct {
	visibleNamespaces
	typing   bool
	typed    string
	complete bool // the sidebar would show all that was found
	denied   bool // the server does not list them for this user
}

// detectsNamespaces reports whether the user decides what the namespaces are.
func (c *connectionConfig) detectsNamespaces() bool { return c.nacos().Login.Kind == passwordLogin }

func scopeTitle(c *connectionConfig) string {
	if c.detectsNamespaces() {
		return "Detect and select accessible namespaces"
	}
	return "Choose visible namespaces"
}

// scoped reports whether it was decided what the connection is for. The web client asks
// before it saves one without that.
func (d *connectionDialog) scoped() bool {
	return !d.kind.isNacos() || !d.config.detectsNamespaces() || d.everyNamespace || len(d.config.nacos().Managed) > 0 || len(d.config.VisibleDatabases) > 0
}

var unlistedNamespaces = regexp.MustCompile(`NACOS_ERROR\[(?:rnacosNamespaceDirectoryUnavailable|v3ManagedNamespacesRequired|managedNamespacesRequired)\]`)

func (w *workspace) pickNamespaces(automatic bool) {
	d := &w.dialog
	draft, err := d.ready()
	if err != nil {
		d.said(err.Error(), true)
		return
	}
	s := d.config.nacos()
	p := &d.scope
	*p = scopePicker{visibleNamespaces: visibleNamespaces{open: true, loads: p.loads + 1}, typed: strings.Join(s.Managed, "\n")}
	if p.typing = s.Discovery == manually && !automatic; p.typing {
		return
	}
	p.loading = true
	load := p.loads
	w.background.run(func() func() {
		var found struct {
			Namespaces []nacosNamespace `json:"namespaces"`
			Complete   bool             `json:"complete"`
		}
		err := w.core.call("nacos.draftNamespaces", draft, &found)
		return func() {
			if p.loads != load || !p.open {
				return
			}
			p.loading, p.chosen, p.complete = false, map[string]bool{}, found.Complete
			if err != nil {
				if p.failure = err.Error(); unlistedNamespaces.MatchString(p.failure) {
					p.denied, p.failure = true, tr("This Nacos ordinary user cannot list namespaces or authorization data. Enter at least one namespace ID it is allowed to manage and try again.")
				}
				return
			}
			p.all = nacosNamespaces(found.Namespaces)
			visible := d.config.VisibleDatabases
			for _, n := range p.all {
				if visible == nil || slices.ContainsFunc(visible, func(id string) bool { return publicNamespace(id) == publicNamespace(n.ID) }) {
					p.chosen[publicNamespace(n.ID)] = true
				}
			}
		}
	})
}

// managed are the namespaces that were typed.
func (p *scopePicker) managed() []string { return distinctLines(namespaceBreak.Split(p.typed, -1)) }

func (p *scopePicker) save(d *connectionDialog) {
	s := d.config.nacos()
	if p.typing {
		s.Managed, s.Discovery = p.managed(), manually
		d.config.VisibleDatabases, d.everyNamespace = s.Managed, false
	} else {
		s.Managed, s.Discovery = nil, automatically
		d.config.VisibleDatabases = p.visible()
		if d.everyNamespace = p.complete && len(p.visible()) == len(p.all); d.everyNamespace {
			d.config.VisibleDatabases = nil // so that new ones show too
		}
	}
	d.config.keepNacos(s)
	p.open = false
}

func (p *scopePicker) declare(w *workspace) {
	d := &w.dialog
	if !p.open {
		return
	}
	cancelled, saved := false, false
	ui.Key("namespace scope")
	dismissed, closed := dialog{title: tr(scopeTitle(&d.config)), width: 460}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			name := firstText(strings.TrimSpace(d.config.Name), d.kind.label)
			about := trf("Choose the namespaces to show in the sidebar for %s.", name)
			if d.config.detectsNamespaces() {
				about = trf("DBX verifies configuration and service read access before offering namespaces for %s.", name)
			}
			ui.Wrap(about).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			mode := automatically
			if p.typing {
				mode = manually
			}
			before := mode
			pickOne(&mode, words{{automatically, "Detect automatically"}, {manually, "Add manually"}}, func(string) bool { return !p.loading })
			if mode != before {
				if p.typing = mode == manually; !p.typing {
					ui.After(func() { w.pickNamespaces(true) })
				}
			}
			if p.typing {
				p.declareTyped(&d.config)
				return
			}
			p.declareChoice(p.complete, func() {
				clear(p.chosen)
				for _, n := range p.all {
					p.chosen[publicNamespace(n.ID)] = true
				}
				p.save(d)
			})
			if p.denied && compactButton("Add manually", nil).Clicked() {
				p.typing = true
			}
		})
	}, func() {
		ui.Spacer()
		cancelled = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		ready := p.typing && len(p.managed()) > 0 || !p.typing && !p.loading && p.failure == "" && len(p.chosen) > 0
		saved = enabled(textButton(tr("Save"), primaryButton, nil), ready).Clicked()
	})
	switch {
	case saved:
		p.save(d)
	case cancelled || dismissed || closed:
		p.open = false
		p.loads++
	}
}

func (p *scopePicker) declareTyped(c *connectionConfig) {
	if s := c.nacos(); s.isAdmin() {
		warningLine(tr("This uses the Nacos 3 Admin API (normally port 8848). An ordinary user must enter namespace IDs, not display names. Copy the ID from Nacos Console namespace details or role-permission resources."))
	}
	ui.Column().FillWidth().Gap(6).Children(func() {
		ui.Row().FillWidth().Items(ui.Center).Children(func() {
			sectionTitle("Managed namespace IDs")
			ui.Spacer()
			ui.Text(tr("Comma or new line separated")).FontSize(11).Color(mutedInk)
		})
		ui.TextArea(&p.typed, tr("Managed namespace IDs"), tr("For example: public, f8b8c4e2-8195-4041-adb2-683a8259384b")).FillWidth().Height(128)
		hint(tr("Enter namespace IDs separated by commas or new lines. DBX skips namespace directory discovery and verifies configuration read access when connecting."))
	})
	if len(p.managed()) == 0 {
		ui.Text(tr("Enter at least one namespace ID.")).FontSize(12).Color(danger)
	}
}
