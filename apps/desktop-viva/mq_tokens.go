package main

import (
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

type pulsarTokenRecord struct {
	ID          string `json:"id"`
	Algorithm   string `json:"algorithm"`
	Fingerprint string `json:"tokenFingerprint"`
	Expires     string `json:"expiresAt"`
	Created     string `json:"createdAt"`
	Note        string `json:"note"`
}

// pulsarTokens makes tokens for a role, and lists those that were made
// (PermissionsPanel.vue).
type pulsarTokens struct {
	open    bool
	title   string
	role    string
	actions map[string]*bool
	forever bool
	days    string
	note    string
	problem string
	making  mqRequest
	token   string // the one that was just made, which nobody can see again
	listing mqRequest
	records []pulsarTokenRecord
	table   mqTable
}

func (k *pulsarTokens) show(s *mqPermissions, role string) {
	*k = pulsarTokens{
		open: true, title: role, role: role, actions: map[string]*bool{}, forever: true, days: "30",
		making: mqRequest{turn: k.making.turn + 1}, listing: mqRequest{turn: k.listing.turn + 1}, table: mqTable{name: "tokens"},
	}
	for _, action := range s.offered() {
		on := slices.Contains(s.all[role], action) || len(s.all[role]) == 0 && (action == "produce" || action == "consume")
		k.actions[action] = &on
	}
	k.load(s.page)
}

func (k *pulsarTokens) load(p *mqPage) {
	mqRead(p, &k.listing, "mq.tokens", map[string]any{"subject": k.role}, func(records []pulsarTokenRecord) { k.records = records })
}

// noSigningKey reports whether the connection has no key to make tokens with.
func noSigningKey(failure string) bool {
	failure = strings.ToLower(failure)
	return strings.Contains(failure, "token signing is not configured") || strings.Contains(failure, "token signing key is required")
}

func (k *pulsarTokens) issue(s *mqPermissions) {
	p := s.page
	k.problem, k.token, k.making.failure = "", "", ""
	role := strings.TrimSpace(k.role)
	if role == "" {
		k.problem = tr("Role name cannot be empty")
		return
	}
	actions := []string{}
	for _, action := range s.offered() {
		if *k.actions[action] {
			actions = append(actions, action)
		}
	}
	request := map[string]any{"subject": role, "scope": s.place(), "actions": actions}
	expires := "never"
	if !k.forever {
		days, err := strconv.ParseFloat(strings.TrimSpace(k.days), 64)
		if err != nil || days <= 0 || days > 36500 {
			k.problem = tr("Expiry must be greater than 0 days")
			return
		}
		request["expiresInSeconds"] = int64(math.Round(days * 24 * 60 * 60))
		expires = strings.TrimSpace(k.days) + " days"
	}
	if note := strings.TrimSpace(k.note); note != "" {
		request["note"] = note
	}
	p.workspace.guardMq(p.at, mqOperation("Generate token", "scope", p.scopeName(), "role", role, "actions", strings.Join(actions, ", "), "expires", expires), func() {
		mqRead(p, &k.making, "mq.issueToken", map[string]any{"req": request}, func(issued struct {
			Token string `json:"token"`
		}) {
			k.token = issued.Token
			k.load(p)
		})
	})
}

// tokenTime is a time the core tells as text. Without one a token lasts for ever.
func tokenTime(text string) string {
	if text == "" {
		return tr("Permanent")
	}
	at, err := time.Parse(time.RFC3339, text)
	if err != nil {
		return text
	}
	return at.Local().Format("2006-01-02 15:04:05")
}

func (k *pulsarTokens) declare(s *mqPermissions) {
	p := s.page
	mqSheet(&k.open, "client token", trf("Client token: %s", k.title), 760, func() {
		switch failure := firstText(k.problem, k.making.failure, k.listing.failure); {
		case noSigningKey(failure):
			ui.Column().FillWidth().Pad(12).Gap(6).Radius(6).Border(1, amber500.WithAlpha(0.5)).Background(amber500.WithAlpha(0.06)).Children(func() {
				ui.Text(tr("Token signing key not configured")).FontSize(13).Weight(gfx.WeightSemibold).Color(ink)
				ui.Wrap(tr("This MQ connection has no broker token signing key configured, so client tokens cannot be issued.")).FontSize(13).LineHeight(18).Color(ink).FillWidth()
				mqHint(tr("Edit the connection and set \"Broker token signing\" to HS256 SECRET or RS256 PRIVATE, then provide the signing key before generating tokens."))
			})
		case failure != "":
			mqProblem(failure)
		}
		if k.token != "" {
			ui.Key("token")
			ui.Column().FillWidth().Pad(12).Gap(10).Radius(6).Border(1, green500.WithAlpha(0.5)).Children(func() {
				ui.Text(tr("The token is shown only once. Copy and store it immediately.")).FontSize(13).Color(amber500)
				mqBlock(k.token, 110)
				ui.Row().Children(func() {
					if pageButton("Copy token", &lucide.Copy, outlineButton).Clicked() {
						p.workspace.copyText(k.token)
					}
				})
			})
		}
		mqSection("Issue new token", func() {
			mqField(tr("Role"), func() { ui.TextField(&k.role, tr("Role"), "").FillWidth() })
			ui.Key("expiry")
			ui.Row().FillWidth().Gap(16).Items(ui.Center).Children(func() {
				mqCheck(&k.forever, "Never expires")
				ui.Text(tr("Expiry (days)")).FontSize(13).Color(mutedInk)
				ui.TextField(&k.days, tr("Expiry (days)"), "30").Width(100).Height(30).Disabled(k.forever)
			})
			ui.Key("actions")
			ui.Flow().FillWidth().Gap(14).Items(ui.Center).Children(func() {
				ui.Text(trIn("mqPermissions.actions", "Actions")).FontSize(13).Color(mutedInk)
				for _, action := range s.offered() {
					ui.Key(action)
					mqNamedCheck(k.actions[action], action)
				}
			})
			mqField(tr("Note"), func() { ui.TextField(&k.note, tr("Note"), tr("e.g. for rt-erp-server")).FillWidth() })
			ui.Key("issue")
			ui.Row().Children(func() {
				label := "Generate token"
				if k.making.busy {
					label = "Issuing..."
				}
				if enabled(textButton(label, primaryButton, nil), !k.making.busy).Clicked() {
					ui.After(func() { k.issue(s) })
				}
			})
			mqHint(tr("Revoking role permissions does not invalidate issued JWTs immediately; wait for expiry or rotate the broker signing key."))
		})
		mqSection("Issue records", func() {
			if len(k.records) == 0 {
				if k.listing.busy {
					mqHint(tr("Loading..."))
				} else {
					mqHint(tr("No issue records"))
				}
				return
			}
			k.table.columns = []mqColumn{{name: "Time", width: 150, least: 90}, {name: "Algorithm", width: 90, least: 60}, {name: "Expires", width: 150, least: 80}, {name: "Fingerprint", width: 180, least: 90, grows: 1}, {name: "Note", width: 120, least: 60, grows: 1}}
			mqFramed(len(k.records), 36, func() {
				k.table.declare(p.workspace, tr("Issue records"), len(k.records), 36, nil, func(i, column int) {
					record := &k.records[i]
					mqCellText([]string{tokenTime(record.Created), strings.ToUpper(record.Algorithm), tokenTime(record.Expires), record.Fingerprint, orDash(record.Note)}[column])
				})
			})
		})
	})
}
