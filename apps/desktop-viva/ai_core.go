package main

import (
	"encoding/json"
	"slices"
)

// aiConfig is a provider of models as the core has it; see ai.rs. Its key is not among
// what the core tells.
type aiConfig struct {
	ID         string             `json:"id"`
	Name       string             `json:"name"`
	Default    bool               `json:"isDefault"`
	Provider   string             `json:"provider"`
	AuthMethod string             `json:"authMethod"`
	Endpoint   string             `json:"endpoint"`
	Model      string             `json:"model"`
	Models     []aiModel          `json:"models"`
	APIStyle   string             `json:"apiStyle"`
	Headers    map[string]*string `json:"customHeaders"`
	Proxied    bool               `json:"proxyEnabled"`
	Proxy      string             `json:"proxyUrl"`
	AnyCert    bool               `json:"skipTlsVerify"`
	Window     *int               `json:"contextWindow"`
	MaxOutput  *int               `json:"maxOutputTokens"`
	HasKey     bool               `json:"hasKey"`
}

type aiModel struct {
	Name  string `json:"name"`
	Label string `json:"label,omitempty"`
}

// models are the ones to choose from, the default first.
func (c *aiConfig) models() []string {
	var names []string
	for _, name := range append([]string{c.Model}, modelNames(c.Models)...) {
		if name != "" && !slices.Contains(names, name) {
			names = append(names, name)
		}
	}
	return names
}

func modelNames(models []aiModel) []string {
	names := make([]string, len(models))
	for i, model := range models {
		names[i] = model.Name
	}
	return names
}

func (c *aiConfig) preset() *aiProvider { return presetOf(c.Provider, c.Endpoint) }

// runsCommand reports whether the provider is a program on this computer, which this
// client cannot start.
func (c *aiConfig) runsCommand() bool {
	return len(c.Provider) > 4 && c.Provider[len(c.Provider)-4:] == "-cli"
}

// aiChoice is a model of one of the providers.
type aiChoice struct {
	Config string `json:"configId"`
	Model  string `json:"modelId"`
}

// aiSelection is what the clients remember of the assistant; see AiChatSelectionState.
type aiSelection struct {
	Active      *aiChoice        `json:"active"`
	DefaultMode aiMode           `json:"defaultMode"`
	WithResult  bool             `json:"includeQueryResult"`
	RestoreLast bool             `json:"restoreLastConversation"`
	Auto        bool             `json:"defaultAutoRouting"`
	Efforts     []aiEffortChoice `json:"effortPreferences"`
	// The templates to choose at the start, by the type of the database.
	DefaultTemplates map[string][]string `json:"defaultTemplatesByDbType"`
	LastTemplates    map[string][]string `json:"lastUsedTemplatesByDbType"`
}

type aiSettings struct {
	Configs      []aiConfig     `json:"configs"`
	Selection    aiSelection    `json:"selection"`
	MaxTurns     int            `json:"maxAgentTurns"`
	MaxRetries   int            `json:"maxRetries"`
	Instructions string         `json:"instructions"`
	WebSearch    aiSearchStatus `json:"webSearch"`
}

func (s *aiSettings) config(id string) *aiConfig {
	if i := slices.IndexFunc(s.Configs, func(config aiConfig) bool { return config.ID == id }); i >= 0 {
		return &s.Configs[i]
	}
	return nil
}

// model is the one in use: the chosen one, or the default of the default provider. It has
// no provider when there is none that works here.
func (s *aiSettings) model() (*aiConfig, string) {
	if active := s.Selection.Active; active != nil {
		if config := s.config(active.Config); config != nil && !config.runsCommand() {
			return config, active.Model
		}
	}
	var first *aiConfig
	for i := range s.Configs {
		config := &s.Configs[i]
		if config.runsCommand() || first != nil && !config.Default {
			continue
		}
		if first = config; config.Default {
			break
		}
	}
	if first == nil || len(first.models()) == 0 {
		return first, ""
	}
	return first, first.models()[0]
}

type aiSettingsPatch struct {
	Selection    map[string]any `json:"selection,omitempty"`
	MaxTurns     *int           `json:"maxAgentTurns,omitempty"`
	MaxRetries   *int           `json:"maxRetries,omitempty"`
	Instructions *string        `json:"instructions,omitempty"`
}

// aiConfigChange is what the user changed of a provider, or a new one without an ID.
type aiConfigChange struct {
	ID     string         `json:"id"`
	Change map[string]any `json:"change"`
}

type aiTest struct {
	Success bool   `json:"success"`
	Message string `json:"message"`
}

// aiQuestion is a turn of the chat for the core, with all that a model is told.
type aiQuestion struct {
	ConfigID     string       `json:"configId"`
	Model        string       `json:"model"`
	Effort       *aiEffort    `json:"effort,omitempty"`
	ConnectionID string       `json:"connectionId"`
	Mode         aiMode       `json:"mode"`
	Action       string       `json:"action"`
	Locale       string       `json:"locale"`
	Text         string       `json:"text"`
	Messages     []aiTurn     `json:"messages"`
	Target       aiContext    `json:"target"`
	Table        *aiTable     `json:"table,omitempty"`
	Databases    []string     `json:"databases"`
	WithResult   bool         `json:"includeQueryResult"`
	Selections   []aiExcerpt  `json:"selections"`
	Confirmed    string       `json:"confirmedSql,omitempty"`
	Mentions     []aiMention  `json:"mentions"`
	SQLFiles     []namedSQL   `json:"sqlFiles"`
	Files        []*aiFile    `json:"files"`
	Images       []aiImage    `json:"images"`
	WebSearch    bool         `json:"webSearch"`
	Plugins      []string     `json:"pluginConnections"`
	Topic        *aiTopic     `json:"pluginContext,omitempty"`
	Templates    []aiTemplate `json:"templates"`
}

// namedSQL is a file of the SQL library.
type namedSQL struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	SQL  string `json:"sql"`
}

// aiTurn is a message before the question.
type aiTurn struct {
	Role       string      `json:"role"`
	Kind       string      `json:"kind,omitempty"`
	Content    string      `json:"content"`
	Selections []aiExcerpt `json:"selections,omitempty"`
	Mentions   []aiMention `json:"mentions,omitempty"`
	Omitted    bool        `json:"selectionsOmitted,omitempty"`
	Files      []*aiFile   `json:"files,omitempty"`
}

// aiContext is what the user looks at: AiContextTarget of ai.ts.
type aiContext struct {
	ConnectionID string    `json:"connectionId"`
	Database     string    `json:"database"`
	Schema       string    `json:"schema,omitempty"`
	SQL          string    `json:"sql"`
	Result       *aiResult `json:"result,omitempty"`
}

type aiTable struct {
	Schema string `json:"schema,omitempty"`
	Name   string `json:"tableName"`
}

// aiResult is the start of a result, or its error in a cell.
type aiResult struct {
	Columns []string  `json:"columns"`
	Rows    [][]value `json:"rows"`
	Failed  bool      `json:"execution_error,omitempty"`
}

// aiEvent is news of a reply: AgentEvent of dbx-core.
type aiEvent struct {
	Type      string          `json:"type"`
	Delta     string          `json:"delta"`
	Action    string          `json:"action"`
	Turn      int             `json:"turn"`
	CallID    string          `json:"tool_call_id"`
	Tool      string          `json:"tool_name"`
	Args      json.RawMessage `json:"args"`
	Result    json.RawMessage `json:"result"`
	Failed    bool            `json:"is_error"`
	SQL       string          `json:"sql"`
	Message   string          `json:"message"`
	Input     int             `json:"input_tokens"`
	Output    int             `json:"output_tokens"`
	Summary   string          `json:"summary"`
	Compacted int             `json:"compacted_messages"`
	Session   string          `json:"session"`
	Outcome   string          `json:"outcome"`
	aiApproval
}

func (w *workspace) loadAI() {
	w.loadTemplates()
	w.background.run(func() func() {
		var settings aiSettings
		err := w.core.call("ai.load", struct{}{}, &settings)
		return func() {
			if err != nil {
				w.report(err)
				return
			}
			w.ai.take(w, settings)
			if opening := w.ai.opening; opening != nil {
				w.ai.opening = nil
				w.openTopic(*opening)
			}
		}
	})
}

// changeAI changes the settings of the assistant here and in the core.
func (w *workspace) changeAI(patch aiSettingsPatch) {
	w.background.run(func() func() {
		err := w.core.call("ai.update", patch, new(any))
		return func() {
			if err != nil {
				w.report(err)
			}
			w.loadAI()
		}
	})
}
