package main

import (
	"cmp"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

// savedFolder is a folder of the SQL library.
type savedFolder struct {
	ID           string `json:"id"`
	ConnectionID string `json:"connectionId"`
	ParentID     string `json:"parentFolderId,omitempty"`
	Name         string `json:"name"`
	Order        int    `json:"orderIndex"`
	Created      string `json:"createdAt"`
	Updated      string `json:"updatedAt"`
}

// savedFile is a saved query, with the place it was written for.
type savedFile struct {
	ID           string `json:"id"`
	ConnectionID string `json:"connectionId"`
	FolderID     string `json:"folderId,omitempty"`
	Name         string `json:"name"`
	Database     string `json:"database"`
	Catalog      string `json:"catalog,omitempty"`
	Schema       string `json:"schema,omitempty"`
	SQL          string `json:"sql"`
	HasSQL       bool   `json:"sqlLoaded"` // false leaves the stored SQL alone
	DefaultQuery bool   `json:"isDefaultQuery"`
	Order        int    `json:"orderIndex"`
	Opened       int    `json:"openCount"`
	OpenedAt     string `json:"openedAt,omitempty"`
	Created      string `json:"createdAt"`
	Updated      string `json:"updatedAt"`
}

// savedLibrary is the SQL library as it is stored. The rules of its changes are those of
// savedSqlStore.ts: the storage keeps what it is given.
type savedLibrary struct {
	Folders []savedFolder `json:"folders"`
	Files   []savedFile   `json:"files"`
}

func (core *coreSession) savedLibrary() (library savedLibrary, err error) {
	return library, core.call("library.load", struct{}{}, &library)
}

// saveLibrary stores folders and files, new or changed.
func (core *coreSession) saveLibrary(change savedLibrary) error {
	if len(change.Folders) == 0 && len(change.Files) == 0 {
		return nil
	}
	return core.call("library.save", struct {
		Folders []savedFolder `json:"folders,omitempty"`
		Files   []savedFile   `json:"files,omitempty"`
	}{change.Folders, change.Files}, new(any))
}

func (core *coreSession) deleteSavedFile(id string) error {
	return core.call("library.deleteFile", map[string]string{"id": id}, new(any))
}

func (core *coreSession) deleteSavedFolder(id string) error {
	return core.call("library.deleteFolder", map[string]string{"id": id}, new(any))
}

// timestamp is the time of a change as the other clients write it.
func timestamp() string { return time.Now().UTC().Format("2006-01-02T15:04:05.000Z") }

func (l *savedLibrary) file(id string) *savedFile {
	i := slices.IndexFunc(l.Files, func(f savedFile) bool { return f.ID == id })
	if id == "" || i < 0 {
		return nil
	}
	return &l.Files[i]
}

func (l *savedLibrary) folder(id string) *savedFolder {
	i := slices.IndexFunc(l.Folders, func(f savedFolder) bool { return f.ID == id })
	if id == "" || i < 0 {
		return nil
	}
	return &l.Folders[i]
}

// path is the name of a folder after those it is in.
func (l *savedLibrary) path(id, separator string) string {
	var parts []string
	for folder := l.folder(id); folder != nil && len(parts) < len(l.Folders); folder = l.folder(folder.ParentID) {
		parts = append([]string{folder.Name}, parts...)
	}
	return strings.Join(parts, separator)
}

// within reports whether a folder is another one or in it.
func (l *savedLibrary) within(id, ancestor string) bool {
	for range l.Folders {
		if id == ancestor {
			return true
		}
		folder := l.folder(id)
		if folder == nil {
			return false
		}
		id = folder.ParentID
	}
	return false
}

func (l *savedLibrary) filesWithin(folder string) []savedFile {
	var files []savedFile
	for _, file := range l.Files {
		if file.FolderID != "" && l.within(file.FolderID, folder) {
			files = append(files, file)
		}
	}
	return files
}

// namesake is the other file that has the name of a file in the same place, if any.
func (l *savedLibrary) namesake(file savedFile) *savedFile {
	for i := range l.Files {
		other := &l.Files[i]
		if other.ID != file.ID && other.sharesPlace(file) && strings.EqualFold(withSQLSuffix(other.Name), withSQLSuffix(file.Name)) {
			return other
		}
	}
	return nil
}

func (f savedFile) sharesPlace(other savedFile) bool {
	return f.ConnectionID == other.ConnectionID && f.Catalog == other.Catalog && f.Database == other.Database && f.FolderID == other.FolderID
}

// nameTaken is the error of a name that another file has.
type nameTaken struct{ name, free string }

func (e nameTaken) Error() string {
	return trf("An SQL named %q already exists in this location", e.name)
}

// checkName fails when another file has the name, and tells the next free one.
func (l *savedLibrary) checkName(file savedFile) error {
	if l.namesake(file) == nil {
		return nil
	}
	taken := file.Name
	for next := nameSeries(taken); ; {
		file.Name = next()
		if l.namesake(file) == nil {
			return nameTaken{taken, file.Name}
		}
	}
}

var (
	sqlSuffix = regexp.MustCompile(`(?i)\.sql$`)
	numbered  = regexp.MustCompile(`^(.+?)([ _]?\()(\d+)\)$|^(.+?)_(\d+)$`)
)

func withSQLSuffix(name string) string {
	name = strings.TrimSpace(name)
	if name == "" || sqlSuffix.MatchString(name) {
		return name
	}
	return name + ".sql"
}

// nameSeries counts on from the number at the end of a name, or from (2)
// (savedSqlFileName.ts).
func nameSeries(name string) func() string {
	base := sqlSuffix.ReplaceAllString(withSQLSuffix(name), "")
	before, after, index := base+" (", ").sql", 1
	if found := numbered.FindStringSubmatch(base); found != nil {
		if found[1] != "" {
			before = found[1] + found[2]
			index, _ = strconv.Atoi(found[3])
		} else {
			before, after = found[4]+"_", ".sql"
			index, _ = strconv.Atoi(found[5])
		}
	}
	return func() string {
		index++
		return before + strconv.Itoa(index) + after
	}
}

func compareNames(a, b string) int { return compareNatural(a, b) }

func byOrder(a, b savedFile) int {
	return cmp.Or(a.Order-b.Order, compareNames(a.Name, b.Name), strings.Compare(a.ID, b.ID))
}

func foldersByOrder(a, b savedFolder) int {
	return cmp.Or(a.Order-b.Order, compareNames(a.Name, b.Name), strings.Compare(a.ID, b.ID))
}

// newFolder is a folder at the end of its parent.
func (l *savedLibrary) newFolder(connection, parent, name string) savedFolder {
	folder := savedFolder{ID: randomID(), ConnectionID: connection, ParentID: parent, Name: name, Created: timestamp()}
	folder.Updated = folder.Created
	for _, other := range l.Folders {
		if other.ConnectionID == connection && other.ParentID == parent {
			folder.Order = max(folder.Order, other.Order+1)
		}
	}
	return folder
}

// addFile gives a new file its ID and its place at the end of its folder.
func (l *savedLibrary) addFile(file savedFile) savedFile {
	file.ID, file.Created, file.Order = randomID(), timestamp(), 0
	for _, other := range l.Files {
		if other.ConnectionID == file.ConnectionID && other.FolderID == file.FolderID {
			file.Order = max(file.Order, other.Order+1)
		}
	}
	return file
}

// place puts files into a folder in front of the file before, or at its end, and returns
// all files whose order that changes.
func (l *savedLibrary) place(ids []string, folder, before string) []savedFile {
	moving := func(file savedFile) bool { return slices.Contains(ids, file.ID) }
	var kept, moved []savedFile
	for _, file := range l.Files {
		if moving(file) {
			moved = append(moved, file)
		} else if file.FolderID == folder {
			kept = append(kept, file)
		}
	}
	slices.SortFunc(kept, byOrder)
	slices.SortFunc(moved, byOrder)
	at := slices.IndexFunc(kept, func(file savedFile) bool { return file.ID == before })
	if at < 0 {
		at = len(kept)
	}
	files := slices.Insert(kept, at, moved...)
	now := timestamp()
	for i := range files {
		files[i].FolderID, files[i].Order, files[i].Updated, files[i].HasSQL = folder, i, now, false
	}
	return files
}

// placeFolder puts a folder into another in front of the folder before, or at its end.
func (l *savedLibrary) placeFolder(id, parent, before string) []savedFolder {
	moved := l.folder(id)
	if moved == nil || l.within(parent, id) {
		return nil
	}
	var folders []savedFolder
	for _, folder := range l.Folders {
		if folder.ParentID == parent && folder.ID != id {
			folders = append(folders, folder)
		}
	}
	slices.SortFunc(folders, foldersByOrder)
	at := slices.IndexFunc(folders, func(folder savedFolder) bool { return folder.ID == before })
	if at < 0 {
		at = len(folders)
	}
	folders = slices.Insert(folders, at, *moved)
	now := timestamp()
	for i := range folders {
		folders[i].ParentID, folders[i].Order, folders[i].Updated = parent, i, now
	}
	return folders
}

// used is how much a file was opened, and lately, as a number to compare.
func (f savedFile) used(now time.Time) float64 {
	const month = 30 * 24 * time.Hour
	recent := 0.0
	if at, err := time.Parse(time.RFC3339, f.OpenedAt); err == nil {
		recent = max(0, 1-float64(max(0, now.Sub(at)))/float64(month))
	}
	return float64(f.Opened)*1000 + recent*999
}

// mostUsed are the files the start page offers (savedSqlHistory.ts): those opened most,
// and among them the last opened.
func (l *savedLibrary) mostUsed(limit int, now time.Time) []savedFile {
	files := slices.Clone(l.Files)
	slices.SortFunc(files, func(a, b savedFile) int {
		return cmp.Or(cmp.Compare(b.used(now), a.used(now)), strings.Compare(b.OpenedAt, a.OpenedAt), strings.Compare(b.Updated, a.Updated), compareNames(a.Name, b.Name))
	})
	return files[:min(limit, len(files))]
}

// ofDatabase are the files written for a database, as the tree of the sidebar lists them.
func (l *savedLibrary) ofDatabase(at target) []savedFile {
	files := slices.DeleteFunc(slices.Clone(l.Files), func(file savedFile) bool {
		return file.ConnectionID != at.ConnectionID || file.Database != at.Database || file.Catalog != ""
	})
	slices.SortFunc(files, func(a, b savedFile) int {
		if a.DefaultQuery != b.DefaultQuery {
			if a.DefaultQuery {
				return -1
			}
			return 1
		}
		return cmp.Or(compareNames(a.Name, b.Name), strings.Compare(a.ID, b.ID))
	})
	return files
}

// lineMatch is a line of a file that has what is searched for.
type lineMatch struct {
	line int // counted from one
	text string
}

const (
	maxMatches      = 3
	maxMatchedLine  = 100
	matchedLineLead = 12
)

// matches finds the lines of SQL that have query, which is in lower case, and the first
// few of them.
func matchLines(sql, query string) (found []lineMatch, total int) {
	for i, line := range strings.Split(sql, "\n") {
		if !strings.Contains(strings.ToLower(line), query) {
			continue
		}
		if total++; total <= maxMatches {
			found = append(found, lineMatch{i + 1, cutLine(strings.TrimSpace(line), query)})
		}
	}
	return found, total
}

// cutLine keeps the part of a line from shortly before the first match on, which a narrow
// panel has room for.
func cutLine(line, query string) string {
	start := strings.Index(strings.ToLower(line), query) - matchedLineLead
	if start <= 5 {
		start = 0
	}
	end := min(len(line), start+maxMatchedLine)
	cut := strings.ToValidUTF8(line[min(start, end):end], "")
	if start > 0 {
		cut = "..." + cut
	}
	if end < len(line) {
		cut += "..."
	}
	return cut
}

// libraryOrder is how the panel sorts what is in a folder.
type libraryOrder uint8

const (
	orderByHand libraryOrder = iota
	orderByName
	orderByNameDown
	orderByCreation
	orderByChange
)

// libraryRow is a folder or a file as the panel lists them.
type libraryRow struct {
	folder  *savedFolder
	file    *savedFile
	depth   int
	files   int // in the folder and those in it, as far as they are found
	matches []lineMatch
	total   int
}

func (r libraryRow) id() string {
	if r.folder != nil {
		return r.folder.ID
	}
	return r.file.ID
}

func (r libraryRow) name() string {
	if r.folder != nil {
		return r.folder.Name
	}
	return r.file.Name
}

// librarySearch is what the panel looks for.
type librarySearch struct {
	query   string // in lower case
	content bool   // in the SQL, and not in the names
}

func (s librarySearch) finds(file *savedFile) bool {
	if s.content {
		return strings.Contains(strings.ToLower(file.SQL), s.query)
	}
	return strings.Contains(strings.ToLower(file.Name), s.query)
}

// rows lists the library as savedSqlTreeRows.ts does. A search opens the folders with what
// it found, and a folder whose name it found keeps all of its files.
func (l *savedLibrary) rows(order libraryOrder, search librarySearch, expanded func(id string) bool) []libraryRow {
	var rows []libraryRow
	var list func(parent string, depth int, whole bool) int
	list = func(parent string, depth int, whole bool) int {
		if depth > len(l.Folders) {
			return 0 // folders that are in each other
		}
		var items []libraryRow
		for i := range l.Folders {
			if l.Folders[i].ParentID == parent {
				items = append(items, libraryRow{folder: &l.Folders[i], depth: depth})
			}
		}
		count := 0
		for i := range l.Files {
			if file := &l.Files[i]; file.FolderID == parent && (search.query == "" || whole || search.finds(file)) {
				row := libraryRow{file: file, depth: depth}
				if search.query != "" && search.content {
					row.matches, row.total = matchLines(file.SQL, search.query)
				}
				items = append(items, row)
				count++
			}
		}
		slices.SortFunc(items, order.compare)
		for _, item := range items {
			if item.file != nil {
				rows = append(rows, item)
				continue
			}
			at := len(rows)
			rows = append(rows, item)
			named := search.query != "" && !search.content && strings.Contains(strings.ToLower(item.folder.Name), search.query)
			files := list(item.folder.ID, depth+1, named)
			count += files
			rows[at].files = files
			found := search.query != "" && (named || files > 0 || len(rows) > at+1)
			switch {
			case search.query != "" && !found:
				rows = rows[:at]
			case !found && !expanded(item.folder.ID):
				rows = rows[:at+1]
			}
		}
		return count
	}
	list("", 0, false)
	return rows
}

func (o libraryOrder) compare(a, b libraryRow) int {
	kind := 0
	if (a.folder != nil) != (b.folder != nil) {
		kind = 1
		if a.folder != nil {
			kind = -1
		}
	}
	name := compareNames(a.name(), b.name())
	switch o {
	case orderByCreation, orderByChange:
		return cmp.Or(strings.Compare(b.time(o), a.time(o)), name, kind, strings.Compare(a.id(), b.id()))
	case orderByNameDown:
		name = -name
	case orderByHand:
		if kind == 0 {
			name = cmp.Or(a.order()-b.order(), name)
		}
	}
	return cmp.Or(kind, name, strings.Compare(a.id(), b.id()))
}

func (r libraryRow) order() int {
	if r.folder != nil {
		return r.folder.Order
	}
	return r.file.Order
}

func (r libraryRow) time(by libraryOrder) string {
	switch {
	case r.folder != nil && by == orderByCreation:
		return r.folder.Created
	case r.folder != nil:
		return r.folder.Updated
	case by == orderByCreation:
		return r.file.Created
	}
	return r.file.Updated
}
