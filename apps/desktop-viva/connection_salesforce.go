package main

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// salesforceAuth is how a connection to Salesforce signs in. It has secrets: do not log it.
type salesforceAuth struct {
	Mode         string `json:"mode"`
	Environment  string `json:"environment,omitempty"`
	LoginURL     string `json:"loginUrl,omitempty"`
	ClientID     string `json:"clientId,omitempty"`
	ClientSecret string `json:"clientSecret,omitempty"`
	RefreshToken string `json:"refreshToken,omitempty"`
	Username     string `json:"username,omitempty"`
	Password     string `json:"password,omitempty"`
	AuthorizedAt string `json:"authorizedAt,omitempty"`
}

const (
	tokenSignIn    = "token" // the user has one
	browserSignIn  = "oauth"
	deviceSignIn   = "device"
	passwordSignIn = "password"

	customSalesforce   = "custom"
	salesforceCallback = "http://localhost:27098/callback"
)

func (c *connectionConfig) salesforce() salesforceAuth {
	var stored struct {
		Auth salesforceAuth `json:"auth"`
	}
	_ = json.Unmarshal(c.External, &stored) // one with a token has none
	auth := stored.Auth
	switch auth.Mode {
	case tokenSignIn, browserSignIn, deviceSignIn, passwordSignIn:
	default:
		if auth.Mode = tokenSignIn; auth.RefreshToken+auth.ClientID+auth.AuthorizedAt != "" {
			auth.Mode = browserSignIn // from before there were others
		}
	}
	auth.Environment = firstText(auth.Environment, "production")
	return auth
}

func (c *connectionConfig) setSalesforce(auth salesforceAuth) {
	c.External, _ = json.Marshal(map[string]any{"auth": auth}) // it has only texts
}

// signsIn checks what somebody needs to sign in.
func (auth *salesforceAuth) signsIn() error {
	switch {
	case strings.TrimSpace(auth.ClientID) == "":
		return errors.New(tr("Salesforce Client ID is required."))
	case auth.Environment == customSalesforce && strings.TrimSpace(auth.LoginURL) == "":
		return errors.New(tr("Salesforce custom Login URL is required."))
	case auth.Mode != passwordSignIn:
	case strings.TrimSpace(auth.Username) == "":
		return errors.New(tr("Salesforce username is required."))
	case auth.Password == "":
		return errors.New(tr("Salesforce password is required."))
	}
	return nil
}

func (c *connectionConfig) completeSalesforce() error {
	c.ConnectionString, c.Database, c.Username = "", "", strings.TrimSpace(c.Username)
	auth := c.salesforce()
	if auth.Mode == tokenSignIn {
		c.External = nil
		return nil
	}
	auth.ClientID, auth.ClientSecret = strings.TrimSpace(auth.ClientID), strings.TrimSpace(auth.ClientSecret)
	auth.LoginURL, auth.Username = strings.TrimSpace(auth.LoginURL), strings.TrimSpace(auth.Username)
	if auth.Environment != customSalesforce {
		auth.LoginURL = ""
	}
	if auth.Mode == passwordSignIn {
		auth.RefreshToken = "" // this way has none
	} else {
		auth.Username, auth.Password = "", ""
	}
	c.setSalesforce(auth)
	return nil
}

// takeToken keeps what somebody got who has signed in.
func (c *connectionConfig) takeToken(token salesforceToken, now time.Time) {
	c.Password = token.AccessToken
	if instance := strings.TrimRight(strings.TrimSpace(token.InstanceURL), "/"); instance != "" {
		if !strings.Contains(instance, "://") {
			instance = "https://" + instance
		}
		c.Host = instance
	}
	auth := c.salesforce()
	auth.RefreshToken, auth.AuthorizedAt = firstText(token.RefreshToken, auth.RefreshToken), now.UTC().Format(time.RFC3339)
	c.setSalesforce(auth)
}

type salesforceToken struct {
	AccessToken  string `json:"accessToken"`
	RefreshToken string `json:"refreshToken"`
	InstanceURL  string `json:"instanceUrl"`
}

type deviceCode struct {
	Code    string `json:"userCode"`
	Page    string `json:"verificationUri"`
	Seconds int    `json:"expiresInSecs"`
}

// salesforceStep is what happens while somebody signs in; one of these is set.
type salesforceStep struct {
	Page   string           `json:"page"`
	Code   *deviceCode      `json:"code"`
	Token  *salesforceToken `json:"token"`
	Denied *string          `json:"denied"`
}

func (s *salesforceStep) UnmarshalJSON(data []byte) error {
	if string(data) == `"expired"` {
		return nil // nothing is set
	}
	type plain salesforceStep
	return json.Unmarshal(data, (*plain)(s))
}

// salesforceSignIn is somebody signing in from the form.
type salesforceSignIn struct {
	run     *bool // tells the steps of this one from those of one that was given up
	running bool
	stop    context.CancelFunc
	code    *deviceCode // to be entered elsewhere
	ends    time.Time
	expired bool
	done    string
	problem string
}

// leave gives up signing in, when the form is left or the user wants to begin again.
func (s *salesforceSignIn) leave() {
	if s.stop != nil {
		s.stop()
	}
	*s = salesforceSignIn{}
}

func (w *workspace) signInToSalesforce() {
	d := &w.dialog
	s := &w.dialog.salesforce
	s.leave()
	auth := d.config.salesforce()
	if err := auth.signsIn(); err != nil {
		s.problem = err.Error()
		return
	}
	request := map[string]string{"mode": auth.Mode, "environment": auth.Environment, "clientId": strings.TrimSpace(auth.ClientID)}
	if secret := strings.TrimSpace(auth.ClientSecret); secret != "" {
		request["clientSecret"] = secret
	}
	if auth.Environment == customSalesforce {
		request["loginUrl"] = strings.TrimSpace(auth.LoginURL)
	}
	if auth.Mode == passwordSignIn {
		request["username"], request["password"] = strings.TrimSpace(auth.Username), auth.Password
	}
	ctx, stop := context.WithCancel(context.Background())
	run := new(bool)
	s.running, s.stop, s.run = true, stop, run
	hear := func(steps []salesforceStep) {
		w.background.post(func() {
			for _, step := range steps {
				if s.run == run {
					w.takeSalesforceStep(step)
				}
			}
		})
	}
	w.background.run(func() func() {
		news := followTask(ctx, w.core.call, "salesforce.signIn", request, hear)
		stop()
		return func() {
			if s.run != run {
				return
			}
			for _, step := range news.Updates {
				w.takeSalesforceStep(step)
			}
			if s.running = false; news.State == taskFailed {
				s.problem = news.Error
			}
		}
	})
}

func (w *workspace) takeSalesforceStep(step salesforceStep) {
	d := &w.dialog
	s := &d.salesforce
	switch {
	case step.Page != "":
		if err := app.OpenURL(step.Page); err != nil {
			s.leave()
			s.problem = err.Error()
		}
	case step.Code != nil:
		s.code, s.ends = step.Code, time.Now().Add(time.Duration(step.Code.Seconds)*time.Second)
	case step.Token != nil:
		s.code = nil
		d.config.takeToken(*step.Token, time.Now())
		s.done = trf("Connected to %s", step.Token.InstanceURL)
	case step.Denied != nil:
		s.code, s.problem = nil, firstText(*step.Denied, tr("Authorization denied"))
	default:
		s.code, s.expired = nil, true
	}
}

var (
	salesforceModes        = words{{tokenSignIn, "Access Token"}, {browserSignIn, "Browser OAuth"}, {deviceSignIn, "Device Code"}, {passwordSignIn, "Username & Password"}}
	salesforceEnvironments = words{{"production", "Production"}, {"sandbox", "Sandbox"}, {customSalesforce, "Custom"}}
)

func (w *workspace) declareSalesforce() {
	d := &w.dialog
	config, grid, s := &d.config, basicGrid, &d.salesforce
	auth := config.salesforce()
	before := auth
	still := func(field ui.Box) { field.Disabled(s.running) }
	grid.tall("Instance URL", func() {
		ui.Row().FillWidth().Gap(8).Children(func() {
			ui.TextField(&config.Host, tr("Instance URL"), "https://acme.my.salesforce.com").Basis(0).Grow(1)
			d.number("port", "Port", &config.Port).Width(96).Shrink(0)
		})
		hint("Org hostname or full instance URL; refreshed automatically from the token response after a successful sign-in.")
	})
	grid.row(tr("Authentication"), func() {
		ui.Row().FillWidth().Height(32).Pad(3).Radius(6).Border(1, fieldLine).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
			for _, mode := range salesforceModes {
				ui.Key(mode.value)
				name := tr(mode.text)
				if mode.value == tokenSignIn {
					name = trIn("connection.salesforceAuthModeToken", "Access Token")
				}
				button := stripButton(mode.text, auth.Mode == mode.value, func(tint gfx.Color) {
					ui.Text(name).FontSize(12).Color(tint).Ellipsis()
				})
				if button.Grow(1).FillHeight().Disabled(s.running).Clicked() && auth.Mode != mode.value {
					auth.Mode = mode.value
					s.leave()
				}
			}
		})
	})
	if auth.Mode == tokenSignIn {
		grid.row(tr("Access Token"), func() { d.secret(&config.Password, "Access Token", "Session ID or access token") })
		d.declareSavePassword()
		grid.row("", func() {
			hint("Paste a Salesforce access token or session ID. Use the OAuth options below for browser-based login or device-code authorization.")
		})
	} else {
		grid.row(tr("Environment"), func() {
			chosen, box := choose("Environment", auth.Environment, salesforceEnvironments.options())
			box.FillWidth().Disabled(s.running)
			auth.Environment = chosen
		})
		if auth.Environment == customSalesforce {
			grid.tall("Login URL", func() {
				still(lineField(&auth.LoginURL, "Login URL", "https://login.salesforce.com"))
				hint("Override the Salesforce login URL when your org uses a custom identity endpoint.")
			})
		}
		grid.tall("Client ID", func() {
			still(lineField(&auth.ClientID, "Client ID", tr("Consumer Key from your Connected App")))
			if auth.Mode == browserSignIn {
				hint(trf("Create a Connected App in Salesforce Setup → App Manager, enable OAuth with PKCE, and set the Callback URL to %s.", salesforceCallback))
			} else {
				hint("The Connected App consumer key. These two modes use no callback URL, so an app your admin already created works as-is.")
			}
		})
		grid.row(tr("Client Secret"), func() {
			still(d.secret(&auth.ClientSecret, "Client Secret", "Optional — confidential Connected Apps only; leave empty for PKCE public clients"))
		})
		if auth.Mode == passwordSignIn {
			grid.tall("Username", func() {
				still(lineField(&auth.Username, "Username", "user@example.com"))
				hint("Salesforce username. For sandboxes, include the sandbox suffix (e.g. user@example.com.qas1).")
			})
			grid.tall("User Password", func() {
				still(d.secret(&auth.Password, "User Password", "Password (optionally + security token)"))
				hint("Your Salesforce password. If your IP is not trusted by the org, append your security token directly after the password. Sessions are re-authenticated automatically with these saved credentials.")
			})
		}
	}
	if auth != before {
		config.setSalesforce(auth)
	}
	if auth.Mode != tokenSignIn {
		w.declareSalesforceSignIn(auth)
	}
}

// declareSalesforceSignIn is the button to sign in with, and how far that is.
func (w *workspace) declareSalesforceSignIn(auth salesforceAuth) {
	grid, s := basicGrid, &w.dialog.salesforce
	authorized := auth.RefreshToken != "" || auth.AuthorizedAt != ""
	if authorized && !s.running && s.problem == "" {
		grid.row("", func() {
			stateCard(successInk, successFill, successLine, func() {
				ui.Icon(lucide.ShieldCheck).Size(16, 16).Shrink(0).Color(successInk)
				ui.Text(tr("Authorized (credentials saved)")).FontSize(12).Color(successInk)
			})
		})
	}
	switch {
	case s.code != nil:
		w.declareDeviceCode()
	case s.expired:
		grid.row("", func() {
			ui.Column().FillWidth().PadX(12).PadY(8).Gap(8).Radius(6).Border(1, noticeLine).Background(noticeFill).Children(func() {
				ui.Wrap(tr("Device code expired. Click below to request a new one.")).FontSize(12).LineHeight(16).Color(noticeInk).FillWidth()
				if compactButton("Start over", nil).Clicked() {
					s.leave()
				}
			})
		})
	default:
		label := map[string]string{browserSignIn: "Authorize with Salesforce", deviceSignIn: "Get Device Code", passwordSignIn: "Sign In"}[auth.Mode]
		switch {
		case s.running && auth.Mode != deviceSignIn:
			label = "Waiting for browser login…"
		case authorized && auth.Mode == browserSignIn:
			label = "Re-authorize"
		case authorized && auth.Mode == passwordSignIn:
			label = "Sign In Again"
		}
		grid.row("", func() {
			ui.Row().Gap(8).Items(ui.Center).Children(func() {
				ready := strings.TrimSpace(auth.ClientID) != "" && (auth.Mode != passwordSignIn || strings.TrimSpace(auth.Username) != "" && auth.Password != "")
				if enabled(textButton(label, primaryButton, nil), ready && !s.running).Clicked() {
					ui.After(w.signInToSalesforce)
				}
				if s.running {
					ui.Spinner().Size(16, 16)
					if auth.Mode == browserSignIn && compactButton("Cancel", nil).Clicked() {
						s.leave()
					}
				}
			})
		})
		switch {
		case auth.Mode == deviceSignIn:
			grid.row("", func() {
				hint("If requesting the code fails with an unsupported or disabled-flow error, an admin must enable Device Flow in the Connected App's OAuth settings.")
			})
		case auth.Mode == passwordSignIn:
			grid.row("", func() {
				hint("No callback URL needed — an existing Connected App works. Your profile needs API Enabled and the app's user policy must cover you. The password never returns to this form, so the sign-in button needs it typed again.")
			})
		case s.running:
			grid.row("", func() {
				hint("A browser window should be open. Complete the login in Salesforce; this view will update automatically when it finishes.")
			})
		}
	}
	for _, line := range []struct {
		text string
		tint gfx.Color
	}{{s.problem, danger}, {s.done, successInk}} {
		if line.text != "" {
			grid.row("", func() {
				ui.Wrap(line.text).FontSize(12).LineHeight(18).Color(line.tint).FillWidth().OverflowWrap(ui.OverflowWrapAnywhere)
			})
		}
	}
}

func stateCard(tint, fill, line gfx.Color, content func()) {
	ui.Row().FillWidth().PadX(12).PadY(8).Gap(8).Items(ui.Center).Radius(6).Border(1, line).Background(fill).Children(content)
}

// declareDeviceCode is the code to enter on another page, and how long that can wait.
func (w *workspace) declareDeviceCode() {
	grid, s := basicGrid, &w.dialog.salesforce
	code := s.code
	grid.tall("User Code", func() {
		ui.Row().FillWidth().PadX(12).PadY(8).Gap(8).Items(ui.Center).Radius(6).Border(1, fieldLine).Background(muted.WithAlpha(muted.Alpha * 0.4)).Children(func() {
			ui.Text(code.Code).FontSize(18).Weight(gfx.WeightSemibold).Mono().Color(ink)
			if glyphButton("Copy", 28, lucide.Copy, 16).Clicked() {
				w.copyText(code.Code)
			}
		})
		if code.Page != "" {
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				if compactButton("Open verification page", nil).Clicked() {
					w.report(app.OpenURL(code.Page))
				}
				ui.Text(code.Page).FontSize(11).Mono().Color(mutedInk).Ellipsis()
				if glyphButton("Copy", 24, lucide.Copy, 14).Clicked() {
					w.copyText(code.Page)
				}
			})
		}
	})
	grid.row("", func() {
		ui.Row().FillWidth().Gap(12).Items(ui.Center).Children(func() {
			ui.Spinner().Size(16, 16)
			ui.Text(tr("Waiting for authorization…")).FontSize(12).Color(mutedInk)
			if left := int(time.Until(s.ends).Seconds()); left > 0 {
				ui.Text("· " + trf("%ds remaining", left)).FontSize(12).Color(mutedInk)
				ui.Canvas().RequestFrameIn(time.Second)
			}
			ui.Spacer()
			if compactButton("Cancel", nil).Clicked() {
				s.leave()
			}
		})
	})
	grid.row("", func() { hint("Open the verification page in any browser and enter the user code shown above.") })
}

// Cloudflare D1 is reached by the names of an account and a database.

func (c *connectionConfig) completeD1() error {
	c.Host, c.Database, c.Password = strings.TrimSpace(c.Host), strings.TrimSpace(c.Database), strings.TrimSpace(c.Password)
	c.Port, c.Username, c.SSL, c.URLParams, c.ConnectionString, c.Layers = 443, "", true, "", "", []transportLayer{}
	if c.Host == "" || c.Database == "" || c.Password == "" {
		return errors.New(tr("Cloudflare Account ID, D1 Database ID, and API Token are required."))
	}
	return nil
}

func (d *connectionDialog) declareD1() {
	config, grid := &d.config, basicGrid
	grid.row(tr("Account ID"), func() { lineField(&config.Host, "Account ID", "023e105f4ecef8ad9ca31a8372d0c353") })
	grid.row(tr("Database ID"), func() { lineField(&config.Database, "Database ID", "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx") })
	grid.row(tr("API Token"), func() { d.secret(&config.Password, "API Token", "Cloudflare API Token") })
	d.declareSavePassword()
	grid.row("", func() { hint("The token needs D1 Read permission; writes, DDL, and imports also require D1 Write.") })
}
