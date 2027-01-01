package main

import (
	"embed"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/markdown"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// aiPartner is what more there is to a provider that sponsors DBX:
// AI_PROVIDER_PARTNER_PRESETS of settingsStore.ts.
type aiPartner struct {
	website, keys string
	badge         string // the path of its texts in the web client
	offer, about  string // in English
}

func partner(id, label, endpoint, model, website, keys, offer, about string) aiProvider {
	name := strings.TrimSuffix(id, "-ai")
	return aiProvider{
		id: id, kind: "openai-compatible", label: label, endpoint: endpoint, model: model, style: chatStyle, auth: bearerAuth,
		partner: &aiPartner{website: website, keys: keys, offer: offer, about: about, badge: "ai." + name},
	}
}

// drawn is the partner with a logo that is no picture.
func (p aiProvider) drawn(logo *gfx.Icon) aiProvider {
	p.logo = logo
	return p
}

var aiPartners = []aiProvider{
	partner("apinebula", "APINebula", "https://apinebula.ai/v1", "", "https://apinebula.ai/ref/8b5a4897ead99fda", "https://apinebula.ai/ref/8b5a4897ead99fda", "10% off top-ups", "APINebula is an enterprise-grade AI aggregation platform from Galaxy Recording Bureau, offering stable, cost-effective access to Claude, GPT, Gemini and other full-capacity models through a single API, from as low as 60% of list price, with high concurrency, formal contracts, corporate payment and invoicing.\n🎁 Register through this link and enter the promo code DBX when topping up for 10% off."),
	partner("modelflare", "Modelflare", "https://modelflare.dev/v1", "", "https://modelflare.dev/sign-up?utm_source=github&utm_campaign=dbx", "https://modelflare.dev/sign-up?utm_source=github&utm_campaign=dbx", "$0.25 signup credit", "Modelflare is a full-capacity model API platform operated by Havenbyte LLC (a US company), delivering GPT, Claude, Gemini, Grok and 80+ other models including image and video through one stable, low-cost gateway, with corporate partnerships and invoicing available.\n🎁 Eligible OpenAI-priced groups carry daily cache hit guarantees of 65%/75%/85% with credit for any shortfall; a single US$20 top-up unlocks the 0.015x GPT deal group and US$50 unlocks the 0.03x Claude deal group. Register through this link to claim a $0.25 bonus."),
	partner("modelgo", "ModelGo", "https://api.modelgo.ai/v1", "deepseek-flash", "https://modelgo.ai/?utm_source=dbx&utm_medium=sponsorship&utm_campaign=app&utm_adgroup=provider", "https://modelgo.ai/?utm_source=dbx&utm_medium=sponsorship&utm_campaign=app&utm_adgroup=provider", "50% off DeepSeek", "ModelGo gives you access to Claude, GPT, Gemini, DeepSeek and the latest image, speech and video models with one API key. It supports the OpenAI and Anthropic APIs and works with Claude Code, Codex and Cursor. ModelGo offers 99.99% uptime and 24/7 support. Track costs per request, monitor usage on a dashboard, set budgets and cap spending. 🎁 Sign up for 50% off DeepSeek V4.1 Flash 1214 and earn up to $25 in bonus credit on your first top-up.").drawn(&AiModelgo),
	partner("hualong-ai", "HuaLongAI", "https://api.hualong.online/v1", "deepseek-v4.1-flash", "https://dbx.hualong.online/", "https://dbx.hualong.online/", "$2 promo credit", "🐉 Official-source model relay for heavy AI developers! 100% genuine Codex and Claude series with verifiable token-level billing, enterprise contracts, and invoicing.\n🎉 Sign up through the exclusive link, then follow the instructions on the promotion page to claim $2 in credit!"),
	partner("x6ai", "x6.ai", "https://api.x6.ai/v1", "", "https://console.x6.ai/register?code=EKNZzDPn", "https://console.x6.ai/register?code=EKNZzDPn", "20% off coupon", "x6.ai connects Claude, GPT, Gemini, Grok, and 100+ mainstream models with a single API key, with a guaranteed cache hit rate of at least 91%. The client downloads and signs in in one click with no setup; membership starts at $5/month and supports Alipay, Visa, and Mastercard.\n🎁 Register through this link to get 20%-off and 10%-off coupons. Message customer service \"dbx\" to claim $1."),
	partner("astraflow", "AstraFlow", "https://api.modelverse.cn/v1", "", "https://www.ucloud.cn/site/active/astraflow-credit?ytag=geo_waituo_dbx", "https://console.ucloud.cn/modelverse/experience/api-keys", "¥25 free credit", "AstraFlow by UCloud provides access to 200+ mainstream AI models with a single API key, compatible with the OpenAI API.\n🎁 ¥25 free credit — [claim it now](https://www.ucloud.cn/site/active/astraflow-credit?ytag=geo_waituo_dbx)!"),
	partner("packyapi", "PackyCode", "https://www.packyapi.ai/v1", "", "https://www.packyapi.ai/register?aff=wyDA", "https://www.packyapi.ai/register?aff=wyDA", "$1 free credit", "⚡ PackyCode is a stable API relay for mainstream AI models — one endpoint, one key, automatic failover, and dedicated high-speed routes for Codex and Claude Code.\n🎁 New users get $1 in free credits plus a first top-up discount; pay in RMB at 1:1 with no conversion markups, with group discounts up to 80% off."),
	partner("shengsuanyun", "胜算云", "https://router.shengsuanyun.com/api/v1", "", "https://www.shengsuanyun.com/?from=dbx", "https://www.shengsuanyun.com/?from=dbx", "¥7 free credit", "⚡ Shengsuanyun is an AI-scale execution platform with an enterprise gateway that unifies access to 300+ mainstream models, compatible with the OpenAI, Anthropic, and Gemini protocols.\n🎁 Sign up through the DBX channel to get a ¥7 new-user trial credit."),
}

// The logos of the partners that are pictures.
//
//go:embed ai_partners/*.png
var partnerFiles embed.FS

var partnerLogos = map[string]gfx.Bitmap{}

func partnerLogo(id string) gfx.Bitmap {
	logo, ok := partnerLogos[id]
	if !ok {
		logo = embeddedBitmap(partnerFiles, "ai_partners/"+id+".png")
		logo.ID = 0xdb1<<32 | uint64(len(partnerLogos)+1)
		partnerLogos[id] = logo
	}
	return logo
}

// sameEndpoint reports whether two addresses are of one service: normalizeAiProviderEndpoint.
func sameEndpoint(a, b string) bool {
	normal := func(endpoint string) string {
		return strings.ToLower(strings.TrimRight(strings.TrimSpace(endpoint), "/"))
	}
	return normal(a) == normal(b)
}

// presetOf is the provider that settings were made from: getAiProviderPreset.
func presetOf(kind, endpoint string) *aiProvider {
	for i := range aiPartners {
		if p := &aiPartners[i]; p.kind == kind && sameEndpoint(p.endpoint, endpoint) {
			return p
		}
	}
	for i := range aiProviders {
		if p := &aiProviders[i]; p.kind == kind && (sameEndpoint(p.endpoint, endpoint) || sameEndpoint(p.abroad, endpoint)) {
			return p
		}
	}
	return aiProviderOf(kind)
}

// declareProviders is the list of providers, the partners beside the others.
func (f *aiForm) declareProviders(w *workspace) {
	preset := f.preset()
	name := preset.name()
	if f.importing {
		name = tr("AI Config Importer")
	}
	button := ui.ButtonBase(tr("Provider")+": "+name).FillWidth().Height(32).PadX(10).Gap(8).Radius(6).Items(ui.Center).Justify(ui.Start).Border(1, fieldLine).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	button.Children(func() {
		if f.importing {
			ui.Icon(lucide.Download).Size(16, 16).Color(ink)
		} else {
			preset.declareLogo(16)
		}
		ui.Text(name).FontSize(12).Color(ink).Ellipsis().Basis(0).Grow(1)
		ui.Icon(lucide.ChevronDown).Size(14, 14).Color(mutedInk)
	})
	if button.Clicked() {
		f.choosing = !f.choosing
	}
	ui.Popover(button, &f.choosing, ui.PopoverSpec{Width: 512, Align: ui.Start, Offset: 4, Padding: 6, Instant: true, Radius: 6}, func() {
		ui.Scroll().FillWidth().MaxHeight(360).Children(func() {
			ui.Row().FillWidth().Gap(8).Items(ui.Start).Children(func() {
				for i, list := range [][]aiProvider{aiProviders, aiPartners} {
					ui.KeyInt(i)
					ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
						ui.Text(tr([]string{"Built-in support", "Premium sponsors"}[i])).FontSize(11).Color(mutedInk).PadX(8).PadY(6)
						for j := range list {
							ui.KeyInt(j)
							if list[j].declareChoice(list[j].id == preset.id) {
								f.choose(list[j].id)
								f.choosing = false
							}
						}
						if i == 0 && f.id == "" && w.plugins.importer() != nil {
							ui.Key(importPlugin)
							if choiceRow(tr("AI Config Importer"), f.importing, func() { ui.Icon(lucide.Download).Size(16, 16).Color(ink) }) {
								f.importing, f.choosing = true, false
							}
						}
					})
				}
			})
		})
	})
}

func (p *aiProvider) declareChoice(chosen bool) bool {
	row := ui.ButtonBase(p.name()).FillWidth().Height(30).PadX(8).Gap(8).Radius(4).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	if chosen {
		row.Background(muted)
	}
	row.Children(func() {
		p.declareLogo(16)
		ui.Text(p.name()).FontSize(12).Color(ink).Ellipsis().Basis(0).Grow(1)
		if p.partner != nil {
			ui.Row().Height(18).PadX(6).Radius(9).Center().Shrink(0).Border(1, hairline).Children(func() {
				ui.Text(trIn(p.partner.badge+"Sponsored", p.partner.offer)).FontSize(10).Color(ink)
			})
		}
	})
	return row.Clicked()
}

// declareAbout says who the partner is.
func (p *aiPartner) declareAbout(w *workspace, text *markdown.State) {
	ui.Row().FillWidth().PadX(12).PadY(8).Gap(12).Items(ui.Center).Radius(6).Border(1, primaryInk.WithAlpha(0.2)).Background(primaryInk.WithAlpha(0.05)).Children(func() {
		// A line break in it is one on screen.
		text.Source = strings.ReplaceAll(trIn(p.badge+"Description", p.about), "\n", "\n\n")
		text.AutoHeight, text.Look = true, markdownLook
		text.Style = markdown.Style{Size: 11, LineHeight: 16}
		text.Pointer = w.followLink(text)
		markdown.View(tr("Provider"), text).Basis(0).Grow(1)
		if iconButton("Visit partner website", lucide.ExternalLink).Clicked() {
			w.openURL(p.website)
		}
	})
}
