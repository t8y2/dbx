package main

import "encoding/json"

// tableState is what the session keeps of a tab on a table.
type tableState struct {
	Object  objectRequest   `json:"object"`
	Where   string          `json:"whereInput,omitempty"`
	OrderBy string          `json:"orderByInput,omitempty"`
	Draft   *structureDraft `json:"structureDraft,omitempty"`
	Creates bool            `json:"createsTable,omitempty"` // there is no such table yet
}

// structureDraft is changes of a table that were not applied: the table as it shall be,
// with what it takes to go on without reading it again.
type structureDraft struct {
	structureInfo
	OriginalComment string     `json:"originalComment"`
	Plan            changePlan `json:"plan"`
}

func (t *tablePage) state() json.RawMessage {
	state := tableState{Object: t.object, Where: t.where.text(), OrderBy: t.order.text()}
	state.Creates = t.structure != nil && t.structure.creating
	if t.structure != nil && t.structure.changed() {
		state.Draft = t.structure.kept()
	}
	data, _ := json.Marshal(state)
	return data
}

// reopenTable makes the tab of a table again, which waits to be asked for what it shows. A
// tab without a state is one of an earlier version, which had the SQL in an editor.
func (w *workspace) reopenTable(saved savedTab) *queryTab {
	var state tableState
	if err := json.Unmarshal(saved.State, &state); err != nil || state.Object.Name == "" && !state.Creates {
		object := saved.Object
		if object == nil || saved.Original != nil {
			return w.reopenQuery(saved) // with the SQL, which may be the user's
		}
		state = tableState{Object: objectRequest{target: saved.place(), Name: object.Name, Kind: object.Kind, TableType: object.TableType}}
	}
	tab := w.newTab(saved.Title, saved.place(), "")
	tab.showTable(state.Object)
	page := tab.table
	page.where.set(state.Where)
	page.order.set(state.OrderBy)
	page.waiting = true
	if saved.Kind == structureKind {
		page.changeStructure()
		page.structure.creating = state.Creates
		if state.Draft != nil {
			page.waiting = false
			page.structure.resume(state.Draft)
		}
	}
	w.sidebar.remember(tab, saved.Object)
	return tab
}

func (s *tableStructure) kept() *structureDraft {
	info := *s.was
	info.Columns, info.Indexes, info.ForeignKeys, info.Comment = s.columns, s.indexes, s.foreignKeys, s.comment
	return &structureDraft{info, s.was.Comment, s.plan}
}

// resume goes on with changes from before. Their statements are made again before they can
// be applied.
func (s *tableStructure) resume(draft *structureDraft) {
	s.take(&draft.structureInfo)
	s.was.Comment = draft.OriginalComment
	s.plan, s.planned = draft.Plan, ""
	s.showPlan()
}
