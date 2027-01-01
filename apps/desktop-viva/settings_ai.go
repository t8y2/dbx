package main

import (
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/markdown"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// aiProvider is a provider with what its settings begin with: AI_PROVIDER_PRESETS of
// settingsStore.ts, but for those that are a program on this computer.
type aiProvider struct {
	id, label, endpoint, model string
	style, auth                string
	kind                       string // what the core knows it as, which is its ID for most
	abroad                     string // the endpoint outside of China, where it is another
	partner                    *aiPartner
	logo                       *gfx.Icon
	dark                       bool // the logo is black
}

const (
	chatStyle      = "completions"
	responsesStyle = "responses"
	messagesStyle  = "anthropic-messages"
	bearerAuth     = "bearer"
	keyAuth        = "api-key"
)

var aiProviders = []aiProvider{
	{id: "claude", kind: "claude", label: "Claude", style: chatStyle, auth: keyAuth, endpoint: "https://api.anthropic.com/v1/messages", model: "claude-sonnet-4-20250514", logo: &AiAnthropic, dark: true},
	{id: "openai", kind: "openai", label: "OpenAI", style: chatStyle, auth: bearerAuth, endpoint: "https://api.openai.com/v1/chat/completions", model: "gpt-4o-mini", logo: &AiOpenai, dark: true},
	{id: "gemini", kind: "gemini", label: "Gemini", style: chatStyle, auth: keyAuth, endpoint: "https://generativelanguage.googleapis.com", model: "gemini-1.5-pro", logo: &AiGooglegemini},
	{id: "deepseek", kind: "deepseek", label: "DeepSeek", style: chatStyle, auth: bearerAuth, endpoint: "https://api.deepseek.com/v1", model: "deepseek-v4-flash", logo: &AiDeepseek},
	{id: "kimi", kind: "kimi", label: "Kimi", style: chatStyle, auth: bearerAuth, endpoint: "https://api.moonshot.cn/v1"},
	{id: "qwen", kind: "qwen", label: "Qwen", style: chatStyle, auth: bearerAuth, endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus", logo: &AiAlibabacloud},
	{id: "zhipu", kind: "zhipu", label: "Zhipu", style: chatStyle, auth: bearerAuth, endpoint: "https://open.bigmodel.cn/api/paas/v4", abroad: "https://api.z.ai/api/paas/v4", model: "glm-5.3", logo: &AiZhipu},
	{id: "zhipu-coding-plan", kind: "zhipu", label: "Zhipu Coding Plan", style: chatStyle, auth: bearerAuth, endpoint: "https://open.bigmodel.cn/api/coding/paas/v4", abroad: "https://api.z.ai/api/coding/paas/v4", model: "glm-5.3", logo: &AiZhipu},
	{id: "minimax", kind: "minimax", label: "MiniMax", style: chatStyle, auth: bearerAuth, endpoint: "https://api.minimax.io/v1", model: "MiniMax-M3.1-Flash", logo: &AiMinimax},
	{id: "ollama", kind: "ollama", label: "Ollama", style: chatStyle, auth: bearerAuth, endpoint: "http://localhost:11434/v1", model: "llama3.1", logo: &AiOllama, dark: true},
	{id: "anthropic-compatible", kind: "anthropic-compatible", label: "Anthropic Compatible", style: messagesStyle, auth: bearerAuth, logo: &AiAnthropic, dark: true},
	{id: "openai-compatible", kind: "openai-compatible", label: "OpenAI Compatible", style: chatStyle, auth: bearerAuth, logo: &AiOpenai, dark: true},
	{id: "custom", kind: "custom", label: "Custom", style: chatStyle, auth: bearerAuth},
}

func aiProviderOf(id string) *aiProvider {
	for _, list := range [][]aiProvider{aiProviders, aiPartners} {
		if i := slices.IndexFunc(list, func(provider aiProvider) bool { return provider.id == id }); i >= 0 {
			return &list[i]
		}
	}
	return &aiProvider{id: id, kind: id, label: id}
}

// address is the endpoint its settings begin with: getAiProviderPresetDefaultEndpoint.
func (p *aiProvider) address() string {
	switch inChina := language.Code() == "zh-CN"; {
	case p.id == "minimax" && inChina:
		return "https://api.minimaxi.com/v1"
	case p.abroad != "" && !inChina:
		return p.abroad
	}
	return p.endpoint
}

func (p *aiProvider) name() string {
	if p.id == "custom" {
		return trIn("ai.providerCustom", "Custom")
	}
	return p.label
}

// declareLogo shows a provider in a square of size.
func (provider *aiProvider) declareLogo(size float32) {
	switch {
	case provider.id == "custom":
		ui.Icon(lucide.Settings2).Size(size, size).Shrink(0).Color(mutedInk)
	case provider.logo == nil && provider.partner != nil:
		ui.Image(partnerLogo(provider.id)).Size(size, size).Shrink(0)
	case provider.logo == nil:
		ui.Row().Size(size, size).Shrink(0).Radius(3).Background(muted).Center().Children(func() {
			ui.Text(strings.ToUpper(provider.label[:1])).FontSize(8).Bold().Color(ink)
		})
	case provider.dark:
		ui.Icon(*provider.logo).Size(size, size).Shrink(0).Color(ink).Mono()
	default:
		ui.Icon(*provider.logo).Size(size, size).Shrink(0)
	}
}

// aiPage is the assistant's section of the settings. It changes at once what it changes.
type aiPage struct {
	form      *aiForm
	deleting  *aiConfig
	templates templatePage
	search    searchPage
	imports   aiImport

	turns, retries     string
	instructions       ui.Field
	shown              *aiSettings // what the fields were filled from
	savedInstructions  string
	turnsSet, retryset int
}

// aiForm is a provider while the user changes it.
type aiForm struct {
	id, name, provider, auth string
	chosen                   string // the ID among the presets
	key                      string
	hasKey, reveal           bool
	endpoint, style, model   string
	models                   []aiModel // the user's own
	headers                  []*aiHeader
	window, output           string
	proxied, anyCert         bool
	proxy                    string

	found            []string // the models the provider has
	finding, picking bool
	choosing         bool // of the providers
	importing        bool // from another program instead
	about            markdown.State
	problem          string
	testing, saving  bool
	result           *aiTest
}

// aiHeader is a header the user adds to all requests. The value of a stored one is not
// known here.
type aiHeader struct {
	name, value string
	stored      bool
}

func newAIForm(config *aiConfig) *aiForm {
	if config == nil {
		form := &aiForm{}
		form.choose(aiProviders[0].id)
		return form
	}
	number := func(v *int) string {
		if v == nil {
			return ""
		}
		return strconv.Itoa(*v)
	}
	form := &aiForm{
		id: config.ID, name: config.Name, chosen: config.preset().id, provider: config.Provider, auth: config.AuthMethod, hasKey: config.HasKey, endpoint: config.Endpoint,
		style: config.APIStyle, model: config.Model, models: config.Models, window: number(config.Window), output: number(config.MaxOutput),
		proxied: config.Proxied, anyCert: config.AnyCert, proxy: config.Proxy,
	}
	for name := range config.Headers {
		form.headers = append(form.headers, &aiHeader{name: name, stored: true})
	}
	slices.SortFunc(form.headers, func(a, b *aiHeader) int { return strings.Compare(a.name, b.name) })
	return form
}

// choose begins the settings of a provider anew. A key is for one provider only.
func (f *aiForm) choose(id string) {
	f.importing = false
	provider := aiProviderOf(id)
	f.chosen, f.provider, f.auth, f.endpoint, f.style, f.model = id, provider.kind, provider.auth, provider.address(), provider.style, provider.model
	f.key, f.hasKey, f.models, f.found, f.result = "", false, nil, nil, nil
	if provider.partner != nil && provider.model != "" {
		f.models = []aiModel{{Name: provider.model}}
	}
}

// preset is the provider the user chose, or the one the stored settings look like.
func (f *aiForm) preset() *aiProvider { return aiProviderOf(f.chosen) }

// change is the form for the core.
func (f *aiForm) change() aiConfigChange {
	number := func(text string) any {
		if n, err := strconv.Atoi(strings.TrimSpace(text)); err == nil && n > 0 {
			return n
		}
		return nil
	}
	headers := map[string]any{}
	for _, header := range f.headers {
		if name := strings.TrimSpace(header.name); name != "" {
			if headers[name] = header.value; header.stored && header.value == "" {
				headers[name] = nil // as it is
			}
		}
	}
	change := map[string]any{
		"name": strings.TrimSpace(f.name), "provider": f.provider, "authMethod": f.auth, "endpoint": strings.TrimSpace(f.endpoint),
		"apiStyle": f.style, "model": strings.TrimSpace(f.model), "models": append([]aiModel{}, f.models...), "customHeaders": headers,
		"contextWindow": number(f.window), "maxOutputTokens": number(f.output), "proxyEnabled": f.proxied, "proxyUrl": strings.TrimSpace(f.proxy),
		"skipTlsVerify": f.anyCert,
	}
	if f.key != "" || !f.hasKey {
		change["apiKey"] = strings.TrimSpace(f.key)
	}
	return aiConfigChange{f.id, change}
}

// save stores the form and leaves it.
func (f *aiForm) save(w *workspace) {
	f.saving = true
	request := f.change()
	w.background.run(func() func() {
		err := w.core.call("ai.saveConfig", request, new(string))
		return func() {
			f.saving = false
			if err != nil {
				f.problem = err.Error()
				if name, ok := strings.CutPrefix(f.problem, "ai.configNameExists:"); ok {
					f.problem = trf("Config name '%s' already exists", name)
				}
				return
			}
			if w.settings.ai.form == f {
				w.settings.ai.form = nil
			}
			w.loadAI()
		}
	})
}

func (f *aiForm) test(w *workspace) {
	f.testing, f.result = true, nil
	request := f.change()
	w.background.run(func() func() {
		var result aiTest
		if err := w.core.call("ai.test", request, &result); err != nil {
			result = aiTest{Message: err.Error()}
		}
		return func() { f.testing, f.result = false, &result }
	})
}

// models are what a provider says it has.
func (core *coreSession) models(config aiConfigChange) ([]string, error) {
	var models []struct {
		ID string `json:"id"`
	}
	err := core.call("ai.models", config, &models)
	names := make([]string, len(models))
	for i, model := range models {
		names[i] = model.ID
	}
	return names, err
}

// find asks the provider for its models.
func (f *aiForm) find(w *workspace) {
	f.finding, f.found, f.problem = true, nil, ""
	request := f.change()
	w.background.run(func() func() {
		models, err := w.core.models(request)
		return func() {
			f.finding = false
			if err != nil {
				f.problem, f.picking = tr("Failed to load models")+": "+explained(err.Error()), false
				return
			}
			f.found = models
		}
	})
}

// aiFailures say what to look at, by the category a failure begins with: aiErrorPresentation.ts.
var aiFailures = map[string]string{
	"auth":                      "Authentication or access failed. Check the API key, project permissions, and API availability.",
	"modelNotFound":             "The model is unavailable. Check its model ID and your account access.",
	"rateLimit":                 "The rate limit or quota was exceeded. Retry later or check the account quota.",
	"timeout":                   "The request timed out. Check the network, proxy, and endpoint.",
	"tokenLimit":                "No visible text was generated because the output token limit was exhausted.",
	"safety":                    "Gemini blocked the prompt or response under its safety policy.",
	"emptyResponse":             "The service or proxy closed the stream without returning visible text.",
	"modelDiscoveryUnsupported": "This provider does not support fetching a model list.",
	"network":                   "The network connection failed. Check the endpoint and proxy.",
	"serverError":               "The server returned an error status (usually 5xx), which typically comes from a self-hosted gateway or proxy. Check that the gateway forwards requests correctly, is not returning an error page, and that the backend service is up.",
	"unknown":                   "The test failed for an unclassified reason.",
}

// explained is a failure with what to look at before it.
func explained(message string) string {
	category, rest, ok := strings.Cut(strings.TrimPrefix(message, "["), "]")
	if advice := aiFailures[category]; ok && advice != "" {
		return tr(advice) + "\n" + strings.TrimSpace(rest)
	}
	return message
}

func (w *workspace) declareAISettings() {
	p := &w.settings.ai
	if p.form != nil {
		p.form.declare(w)
		return
	}
	settings := &w.ai.settings
	if !w.ai.loaded {
		ui.Spinner().Size(16, 16)
		return
	}
	ui.Row().FillWidth().Items(ui.Center).Children(func() {
		settingLabel("AI Config List")
		ui.Spacer()
		if textButton(tr("Add Config"), primaryButton, &lucide.Plus).Clicked() {
			p.form = newAIForm(nil)
		}
	})
	if len(settings.Configs) == 0 {
		ui.Text(tr("No AI configs")).FontSize(14).Color(mutedInk)
	}
	for i := range settings.Configs {
		ui.Key(settings.Configs[i].ID)
		p.declareConfig(w, &settings.Configs[i])
	}
	ui.Slot().FillWidth().Height(1).Shrink(0).Background(hairline)
	p.fill(settings)
	p.declareNumber(w, "Agent Turn Limit", "Maximum tool-call turns per API agent run before it pauses and asks you to continue. CLI providers use their own run limits.",
		&p.turns, settings.MaxTurns, 5, 500, 30, func(n int) aiSettingsPatch { return aiSettingsPatch{MaxTurns: &n} })
	p.search.declare(w)
	ui.Slot().FillWidth().Height(1).Shrink(0).Background(hairline)
	settingCard("Default AI Mode", "Mode used when starting a new AI conversation. Switching mode in the current conversation does not change this setting.", func() {
		mode := settings.Selection.DefaultMode
		if mode != agentMode {
			mode = askMode
		}
		if ui.Select(&mode, []aiMode{askMode, agentMode}, aiMode.label).Label(tr("Default AI Mode")).Width(120).Height(32).Shrink(0).Changed() {
			settings.Selection.DefaultMode = mode
			w.changeAI(aiSettingsPatch{Selection: map[string]any{"defaultMode": mode}})
		}
	}).Shrink(0)
	settingCard("Auto Intent Routing by Default", "Start new AI conversations with the Auto action: the assistant detects your intent at send time and routes it to a concrete action. Does not change the current conversation.", func() {
		if settingSwitch("Auto Intent Routing by Default", &settings.Selection.Auto, 32, 18).Changed() {
			w.changeAI(aiSettingsPatch{Selection: map[string]any{"defaultAutoRouting": settings.Selection.Auto}})
		}
	}).Shrink(0)
	settingCard("Restore last AI conversation", "When enabled, opening the AI assistant loads the most recently updated conversation instead of a blank one.", func() {
		if settingSwitch("Restore last AI conversation", &settings.Selection.RestoreLast, 32, 18).Changed() {
			w.changeAI(aiSettingsPatch{Selection: map[string]any{"restoreLastConversation": settings.Selection.RestoreLast}})
		}
	}).Shrink(0)
	settingCard("Send query results to AI", "When enabled, includes a preview of the first 5 rows of query results in AI conversation context. Disabled by default to protect sensitive row data.", func() {
		if settingSwitch("Send query results to AI", &settings.Selection.WithResult, 32, 18).Changed() {
			w.changeAI(aiSettingsPatch{Selection: map[string]any{"includeQueryResult": settings.Selection.WithResult, "excludeQueryResult": !settings.Selection.WithResult}})
		}
	}).Shrink(0)
	p.declareNumber(w, "Max Retries", "Number of automatic retries on transient API errors (rate limits, timeouts, network blips). Applies to all API-backed AI providers. CLI providers are unaffected.",
		&p.retries, settings.MaxRetries, 0, 10, 2, func(n int) aiSettingsPatch { return aiSettingsPatch{MaxRetries: &n} })
	p.declareInstructions(w, settings)
	p.templates.declare(w)
	p.declareDeletion(w)
}

// fill puts the settings into the fields when they were read anew.
func (p *aiPage) fill(settings *aiSettings) {
	if p.turnsSet != settings.MaxTurns {
		p.turnsSet, p.turns = settings.MaxTurns, strconv.Itoa(settings.MaxTurns)
	}
	if p.retryset != settings.MaxRetries+1 {
		p.retryset, p.retries = settings.MaxRetries+1, strconv.Itoa(settings.MaxRetries)
	}
	if p.savedInstructions != settings.Instructions {
		p.savedInstructions = settings.Instructions
		p.instructions.SetText(settings.Instructions)
	}
}

func (p *aiPage) declareConfig(w *workspace, config *aiConfig) {
	row := ui.Row().FillWidth().Shrink(0).PadX(12).PadY(10).Gap(12).Items(ui.Center).Radius(6).Border(1, hairline).Background(barFill)
	if config.Default {
		row.Border(1, primaryInk.WithAlpha(0.6)).Background(primaryInk.WithAlpha(0.06))
	}
	row.Children(func() {
		config.preset().declareLogo(16)
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
			ui.Row().Gap(8).Items(ui.Center).Children(func() {
				ui.Text(config.Name).FontSize(14).LineHeight(18).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
				if config.Default {
					ui.Row().Height(18).PadX(8).Radius(9).Center().Background(primaryInk).Children(func() {
						ui.Text(trIn("ai.default", "Default")).FontSize(11).Weight(gfx.WeightMedium).Color(onPrimary)
					})
				}
			})
			about := config.preset().name()
			if config.runsCommand() {
				about += " · " + tr("only in the DBX desktop client")
			}
			ui.Text(about).FontSize(12).Color(mutedInk).Ellipsis()
		})
		if config.runsCommand() {
			return
		}
		if !config.Default && textButton(tr("Set as Default"), quietButton, nil).Clicked() {
			id := config.ID
			w.background.run(func() func() {
				err := w.core.call("ai.setDefault", map[string]string{"id": id}, new(any))
				return func() { w.report(err); w.loadAI() }
			})
		}
		if textButton(tr("Edit"), quietButton, nil).Clicked() {
			p.form = newAIForm(config)
		}
		if textButton(tr("Delete"), quietButton, nil).Clicked() {
			doomed := *config
			p.deleting = &doomed
		}
	})
}

func (p *aiPage) declareDeletion(w *workspace) {
	config := p.deleting
	if config == nil {
		return
	}
	keepID := dialogPart("Delete Config", "keep")
	kept, agreed := false, false
	dismissed, closed := dialog{title: tr("Delete Config"), width: 420, focus: keepID}.declare(func() {
		ui.Wrap(tr("Delete this config?") + "\n" + config.Name).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
	}, func() {
		ui.Spacer()
		kept = textButton(tr("Cancel"), outlineButton, nil).Hit(keepID, tr("Cancel")).Clicked()
		agreed = textButton(tr("Delete"), dangerButton, nil).Clicked()
	})
	if agreed {
		w.background.run(func() func() {
			err := w.core.call("ai.deleteConfig", map[string]string{"id": config.ID}, new(any))
			return func() { w.report(err); w.loadAI() }
		})
	}
	if kept || agreed || dismissed || closed {
		p.deleting = nil
	}
}

// declareNumber is a number with a button that stores it.
func (p *aiPage) declareNumber(w *workspace, label, about string, typed *string, stored, least, most, standard int, patch func(int) aiSettingsPatch) {
	ui.Column().FillWidth().Shrink(0).Gap(8).Children(func() {
		settingLabel(label)
		ui.Wrap(tr(about)).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			ui.TextField(typed, tr(label), "").Width(128).Height(32).FontSize(14)
			ui.Text(trf("%d–%d, default %d", least, most, standard)).FontSize(12).Color(mutedInk)
			ui.Spacer()
			n, err := strconv.Atoi(strings.TrimSpace(*typed))
			ui.Key(label)
			if enabled(textButton(tr("Save"), primaryButton, nil), err == nil && n >= least && n <= most && n != stored).Clicked() {
				w.changeAI(patch(n))
			}
		})
	})
}

const maxInstructions = 8000

func (p *aiPage) declareInstructions(w *workspace, settings *aiSettings) {
	ui.Column().FillWidth().Shrink(0).Gap(8).Children(func() {
		settingLabel("Global Custom Instructions")
		ui.Wrap(tr("Automatically applied to all AI conversations.")).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
		ui.TextArea(&p.instructions, tr("Global Custom Instructions"), tr("Automatically applied to all AI conversations."), ui.MaxLength(maxInstructions)).FillWidth().Height(84).FontSize(12)
		ui.Row().FillWidth().Items(ui.Center).Children(func() {
			text := p.instructions.Text()
			ui.Text(trf("%d/%d characters", len([]rune(text)), maxInstructions)).FontSize(12).Color(mutedInk)
			ui.Spacer()
			if enabled(textButton(tr("Save"), primaryButton, nil), text != settings.Instructions).Clicked() {
				w.changeAI(aiSettingsPatch{Instructions: &text})
			}
		})
	})
}

// formRow is a label beside its control, as wide as the page allows.
func formRow(label string, control func()) {
	ui.Row().FillWidth().Shrink(0).Gap(12).Items(ui.Center).Children(func() {
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Basis(0).Grow(1)
		ui.Column().Basis(0).Grow(2).MinWidth(0).Gap(4).Children(control)
	})
}

func formNote(text string) { ui.Wrap(tr(text)).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth() }

func (f *aiForm) declare(w *workspace) {
	p := &w.settings.ai
	title := "Add Config"
	if f.id != "" {
		title = "Edit Config"
	}
	ui.Row().FillWidth().Items(ui.Center).Children(func() {
		if textButton(tr("Back"), quietButton, &lucide.ArrowLeft).Clicked() {
			p.form = nil
		}
		ui.Spacer()
		settingLabel(title)
	})
	field := func(value *string, label, hint string) ui.Box {
		return ui.TextField(value, tr(label), tr(hint)).FillWidth().Height(32).FontSize(12)
	}
	if !f.importing {
		formRow("Config Name", func() { field(&f.name, "Config Name", "Enter config name") })
	}
	formRow("Provider", func() {
		f.declareProviders(w)
		if f.importing {
			return
		}
		if partner := f.preset().partner; partner != nil {
			partner.declareAbout(w, &f.about)
		}
	})
	if f.importing {
		p.imports.declare(w)
		return
	}
	claude := f.provider == "claude" || f.provider == "anthropic-compatible" || f.style == messagesStyle
	if claude {
		formRow("Authentication", func() {
			names := map[string]string{keyAuth: "API Key", bearerAuth: "Auth Token"}
			ui.Select(&f.auth, []string{keyAuth, bearerAuth}, func(auth string) string { return tr(names[auth]) }).Label(tr("Authentication")).Width(160).Height(32)
		})
	}
	keyLabel := "API Key"
	if claude && f.auth == bearerAuth {
		keyLabel = "Auth Token"
	}
	formRow(keyLabel, func() {
		hint := ""
		if f.hasKey {
			hint = "Saved. Type to replace it."
		}
		partner := f.preset().partner
		if partner == nil {
			passwordField(&f.key, &f.reveal, keyLabel, hint).FillWidth().FontSize(12)
			return
		}
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			passwordField(&f.key, &f.reveal, keyLabel, hint).Basis(0).Grow(1).FontSize(12)
			if textButton(tr("Get API key"), outlineButton, &lucide.ExternalLink).Clicked() {
				w.openURL(partner.keys)
			}
		})
	})
	formRow("Endpoint", func() {
		field(&f.endpoint, "Endpoint", "https://")
		if f.style == messagesStyle {
			formNote("Anthropic Messages compatible APIs usually use /v1/messages.")
		} else if f.provider == "openai-compatible" {
			formNote("Most OpenAI-compatible APIs require the /v1 path prefix.")
		}
	})
	formRow("Custom Headers", func() { f.declareHeaders() })
	if slices.Contains([]string{"openai", "openai-compatible", "custom"}, f.provider) {
		formRow("API", func() {
			ui.Row().FillWidth().Gap(8).Children(func() {
				styles := []struct{ id, path string }{{chatStyle, "/chat/completions"}, {responsesStyle, "/responses"}}
				if f.provider == "custom" {
					styles = append(styles, struct{ id, path string }{messagesStyle, "/messages"})
				}
				for _, style := range styles {
					button := textButton(style.path, outlineButton, nil).Basis(0).Grow(1).Justify(ui.Center)
					if f.style == style.id {
						button.Background(primaryInk.WithAlpha(0.1)).Border(1, primaryInk.WithAlpha(0.4))
					}
					if button.Clicked() {
						f.style = style.id
					}
				}
			})
		})
	}
	formRow("Default Model", func() { f.declareModel(w) })
	formRow("Context Window", func() {
		field(&f.window, "Context Window", "Auto (detect from model name)")
		formNote("Tokens. Leave empty to auto-detect. Set manually for local/custom models.")
	})
	formRow("Max Output Tokens", func() { field(&f.output, "Max Output Tokens", "Auto (per action)") })
	formRow("Proxy", func() {
		ui.Checkbox(&f.proxied, tr("Send AI requests through proxy")).FontSize(12)
		if f.proxied {
			field(&f.proxy, "Proxy URL", "socks5://127.0.0.1:7890")
		}
	})
	formRow("SSL certificate", func() {
		ui.Checkbox(&f.anyCert, tr("Skip SSL certificate verification")).FontSize(12)
		if f.anyCert {
			formNote("Only skip for trusted endpoints with self-signed certificates. Skipping verification makes traffic vulnerable to interception.")
		}
	})
	if f.problem != "" {
		ui.Wrap(f.problem).FontSize(12).LineHeight(16).Color(danger).FillWidth()
	}
	if result := f.result; result != nil {
		color, text := danger, result.Message
		if result.Success {
			color = succeededFill
		} else {
			text = explained(text)
		}
		ui.Wrap(text).FontSize(12).LineHeight(16).Color(color).FillWidth()
	}
	ui.Row().FillWidth().Shrink(0).Gap(8).Items(ui.Center).Children(func() {
		ready := strings.TrimSpace(f.endpoint) != ""
		if enabled(textButton(tr("Test"), outlineButton, nil), ready && !f.testing).Clicked() {
			f.test(w)
		}
		if f.testing {
			ui.Spinner().Size(14, 14)
		}
		ui.Spacer()
		if textButton(tr("Cancel"), outlineButton, nil).Clicked() {
			p.form = nil
		}
		if enabled(textButton(tr("Save"), primaryButton, nil), strings.TrimSpace(f.name) != "" && !f.saving).Clicked() {
			f.save(w)
		}
	})
}

func (f *aiForm) declareHeaders() {
	gone := -1
	for i, header := range f.headers {
		ui.KeyInt(i)
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			ui.TextField(&header.name, tr("Custom Headers"), "X-Tenant-ID").Basis(0).Grow(2).Height(32).FontSize(12)
			hint := tr("tenant-a")
			if header.stored {
				hint = tr("Saved. Type to replace it.")
			}
			ui.TextField(&header.value, header.name, hint).Basis(0).Grow(3).Height(32).FontSize(12)
			if iconButton("Delete", lucide.Trash2).Clicked() {
				gone = i
			}
		})
	}
	if gone >= 0 {
		f.headers = slices.Delete(f.headers, gone, gone+1)
	}
	ui.Row().Children(func() {
		if textButton(tr("Add header"), outlineButton, &lucide.Plus).Clicked() {
			f.headers = append(f.headers, &aiHeader{})
		}
	})
	formNote("Extra headers are sent with model discovery, connection tests, chat, and Agent requests. Header values may be sensitive.")
}

// declareModel is the model to begin with, typed or chosen from those the provider has.
func (f *aiForm) declareModel(w *workspace) {
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		ui.TextField(&f.model, tr("Default Model"), tr("Model ID")).Basis(0).Grow(1).Height(32).FontSize(12)
		button := textButton(tr("Select a model"), outlineButton, nil)
		if enabled(button, strings.TrimSpace(f.endpoint) != "").Clicked() {
			if f.picking = !f.picking; f.picking {
				f.find(w)
			}
		}
		ui.Popover(button, &f.picking, ui.PopoverSpec{Width: 280, Align: ui.End, Offset: 4, Padding: 6, Instant: true, Radius: 6}, func() {
			if f.finding {
				ui.Text(tr("Loading models...")).FontSize(12).Color(mutedInk)
				return
			}
			if len(f.found) == 0 {
				ui.Text(tr("No models loaded")).FontSize(12).Color(mutedInk)
			}
			ui.Scroll().FillWidth().MaxHeight(280).Children(func() {
				for _, name := range f.found {
					ui.Key(name)
					if choiceRow(name, name == f.model, func() {}) {
						f.model, f.picking = name, false
						if !slices.Contains(modelNames(f.models), name) {
							f.models = append(f.models, aiModel{Name: name})
						}
					}
				}
			})
		})
	})
}

func matchingNames(names []string, query string) []string {
	query = strings.ToLower(strings.TrimSpace(query))
	return slices.DeleteFunc(slices.Clone(names), func(name string) bool { return !strings.Contains(strings.ToLower(name), query) })
}
