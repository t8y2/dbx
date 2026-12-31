package main

import (
	"cmp"
	"errors"
	"fmt"
	"html"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"
)

var familyNames = map[typeKind]string{
	unknownType: "unknown", integerType: "integer", numericType: "numeric", stringType: "string", booleanType: "boolean",
	temporalType: "temporal", structuredType: "structured", identifierType: "identifier", binaryType: "binary", spatialType: "spatial",
}

// qualityReport is a page about the columns of a result: buildResultQualityHtml of the web
// client. It counts only: no value of the result leaves the program with it.
func qualityReport(result *queryResult, columns []fieldColumn, sampled int, source string, now time.Time) string {
	title := "Data quality report"
	if source != "" {
		title += " · " + source
	}
	title = html.EscapeString(title)
	count := func(n int) string {
		if n == 0 {
			return "0"
		}
		return fmt.Sprintf("<mark>%d</mark>", n)
	}
	var rows []string
	for _, column := range columns {
		facts := describeField(result.Rows[:sampled], column.index, column.typed)
		share := float64(column.filled) / float64(max(sampled, 1))
		distinct := fmt.Sprint(facts.distinct)
		if facts.distinct == 1 {
			distinct = "<mark>1</mark>"
		}
		rows = append(rows, fmt.Sprintf(`<tr><td>%d</td><th scope="row">%s</th><td>%s</td>
<td><meter value="%g"></meter> %s%%</td><td>%s</td><td>%s</td>
<td>%s</td><td>%s</td></tr>`, column.index+1, html.EscapeString(column.name), familyNames[typeKindOf(column.typed)],
			share, trimmedNumber(share*100), count(sampled-column.filled), count(facts.empty), distinct, count(column.filled-facts.distinct)))
	}
	head := ""
	for _, name := range []string{"#", "Column", "Type", "Fill rate", "NULL", "Empty string", "Distinct non-NULL", "Repeated values (after the first)"} {
		head += `<th scope="col">` + name + "</th>"
	}
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>` + title + `</title>
<style>
body{font:15px/1.6 system-ui,sans-serif;margin:4vw;color:#172b40}h1{font-size:24px;margin:0}
p{color:#47596c}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}
td,th{padding:.65em .8em;text-align:right;border-bottom:1px solid #d3dce5}
thead{background:#173454;color:white}th:nth-child(2),td:nth-child(3){text-align:left;overflow-wrap:anywhere}
meter{accent-color:#15765d;width:5em;vertical-align:middle}mark{background:#ffedbf;color:#743800;padding:.1em .4em;border-radius:4px}
</style></head><body><h1>` + title + `</h1><time datetime="` + now.UTC().Format(time.RFC3339) + `">` + now.Format("1/2/2006, 3:04:05 PM") + `</time><p>` +
		fieldScope(sampled, len(result.Rows)) + `</p>
<table><thead><tr>` + head + `</tr></thead>
<tbody>` + strings.Join(rows, "\n") + `</tbody></table></body></html>`
}

func fieldScope(sampled, rows int) string {
	return trf("First %d of %d loaded rows before local filters or edits. Hidden, masked, truncated and oversized columns are excluded.", sampled, rows)
}

// saveReport asks where the report goes and writes it.
func (d *fieldDialog) saveReport(p *resultPane) {
	result, now := &p.current().result, time.Now()
	source := ""
	if table := p.current().grid.set.source; table != nil {
		source = table.Name
	}
	path, err := app.SaveFile(app.SaveFileOptions{
		SuggestedName:    safeFileName(cmp.Or(source, "result")) + "-data-quality-" + now.Format("060102150405") + ".html",
		DefaultExtension: "html", Filters: []app.FileFilter{{Name: "HTML", Pattern: "*.html"}},
	})
	if errors.Is(err, app.ErrCanceled) {
		return
	}
	if err == nil {
		err = os.WriteFile(path, []byte(qualityReport(result, d.columns, d.sampled, source, now)), 0o600)
	}
	toaster := &p.tab.workspace.toaster
	if err != nil {
		toaster.Show(trf("Export failed: %s", err.Error()), "", ui.ToastError)
		return
	}
	toaster.Show(tr("Exported"), filepath.Base(path), ui.ToastSuccess)
}
