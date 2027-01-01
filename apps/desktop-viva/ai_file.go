package main

import (
	"bytes"
	"encoding/base64"
	"image"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// aiFile is a file the user adds to a question: a text, or a picture when it has a media
// type. What is in it is for one question and is not stored.
type aiFile struct {
	Name      string `json:"name"`
	Size      int64  `json:"sizeBytes"`
	Content   string `json:"content,omitempty"`
	Truncated bool   `json:"truncated,omitempty"`
	Encoding  string `json:"effectiveEncoding,omitempty"`
	MediaType string `json:"mediaType,omitempty"`
	Data      string `json:"data,omitempty"`

	path    string
	chosen  string // the encoding the user said it has
	picture *gfx.Bitmap
	viewing bool
}

// aiImage is a picture for the model.
type aiImage struct {
	MediaType string `json:"mediaType"`
	Data      string `json:"data"`
}

// The limits of aiAttachments.ts.
const (
	fileTextLength  = 12_000
	fileTextsLength = 32_000
	fileTextCount   = 8
	pictureCount    = 4
	picturesSize    = 12 << 20
)

// The kinds of mentions that a file leaves in the stored chat.
const (
	textMention    = "file"
	pictureMention = "image"
)

func (f *aiFile) isPicture() bool { return f.MediaType != "" }

func (f *aiFile) mention() aiMention {
	kind := textMention
	if f.isPicture() {
		kind = pictureMention
	}
	return aiMention{Kind: kind, Raw: "@{" + f.Name + "}", Name: f.Name}
}

// filesRoom is how many UTF-16 units of text still fit beside files, or why none do.
func filesRoom(files []*aiFile) (room int, problem string) {
	count, room := 0, fileTextsLength
	for _, file := range files {
		if !file.isPicture() {
			count++
			room -= utf16Length(file.Content)
		}
	}
	switch {
	case count >= fileTextCount:
		problem = "You can attach up to 8 text files at once."
	case room <= 0:
		problem = "Attached text cannot exceed 32,000 characters in total."
	}
	return min(room, fileTextLength), problem
}

// pictureProblem is why a picture does not fit beside files.
func pictureProblem(files []*aiFile, size int64) string {
	count := 0
	for _, file := range files {
		if file.isPicture() {
			count++
			size += file.Size
		}
	}
	switch {
	case count >= pictureCount:
		return "You can attach up to 4 images at once."
	case size > picturesSize:
		return "Attached images cannot exceed 12 MB in total."
	}
	return ""
}

// unreadable reports whether the provider does not take the picture.
func (f *aiFile) unreadable(config *aiConfig) bool {
	return config != nil && config.Provider == "gemini" && f.MediaType == "image/gif"
}

const unreadablePicture = "The selected provider does not support this image format. Remove it or use PNG, JPEG, or WebP."

// attach reads files, one after the other, and adds them to the next question of a chat.
func (w *workspace) attach(c *aiChat, paths []string) {
	if len(paths) == 0 || c.run != nil {
		return
	}
	c.reading++
	draft := c.draft
	var next func(paths []string)
	next = func(paths []string) {
		if len(paths) == 0 || c.draft != draft {
			c.reading--
			return
		}
		room, full := filesRoom(c.files)
		w.background.run(func() func() {
			file, err := w.core.attachment(paths[0], "", max(room, 1))
			return func() {
				if c.draft == draft {
					w.tellFile(c.addFile(w, file, full, err))
				}
				next(paths[1:])
			}
		})
	}
	next(paths)
}

// addFile takes a file that was read for the next question, or says why it does not.
func (c *aiChat) addFile(w *workspace, file *aiFile, full string, err error) (problem string) {
	config, _ := w.ai.settings.model()
	switch {
	case err != nil:
		return fileFailure(err)
	case file.unreadable(config):
		return tr(unreadablePicture)
	case file.isPicture():
		full = pictureProblem(c.files, file.Size)
	}
	if full != "" {
		return tr(full)
	}
	c.files = append(c.files, file)
	if file.Truncated {
		return tr("The CSV was truncated before being sent to AI.")
	}
	return ""
}

// tellFile shows what there is to say about a file.
func (w *workspace) tellFile(said string) {
	if said != "" {
		w.toaster.Show(said, "", ui.ToastDefault)
	}
}

// fileFailure is why the core could not read a file, in the language of the user.
func fileFailure(err error) string {
	switch err.Error() {
	case "This file type is not supported yet. Attach images or text-based files instead.":
		return tr("This file type is not supported yet. Attach images or text-based files instead.")
	case "Images must be 5 MB or smaller.":
		return tr("Images must be 5 MB or smaller.")
	case "Could not read the attachment.":
		return tr("Could not read the attachment.")
	case "Could not decode the attachment with that encoding.":
		return tr("Could not decode the attachment with that encoding.")
	case "The CSV file is empty.":
		return tr("The CSV file is empty.")
	}
	return err.Error()
}

func (core *coreSession) attachment(path, encoding string, room int) (*aiFile, error) {
	file := aiFile{path: path, chosen: encoding}
	request := map[string]any{"path": path, "room": room}
	if encoding != "" {
		request["encoding"] = encoding
	}
	err := core.call("ai.attachment", request, &file)
	if file.isPicture() {
		file.decode()
	}
	return &file, err
}

// decode makes the picture that is shown. There is none of a format Go does not read.
func (f *aiFile) decode() {
	data, err := base64.StdEncoding.DecodeString(f.Data)
	if err != nil {
		return
	}
	if picture, _, err := image.Decode(bytes.NewReader(data)); err == nil {
		bitmap := toBitmap(picture)
		f.picture = &bitmap
	}
}

// reencode reads a text of files again in an encoding the user chose.
func (w *workspace) reencode(c *aiChat, files []*aiFile, file *aiFile, encoding string) {
	others := slices.DeleteFunc(slices.Clone(files), func(other *aiFile) bool { return other == file })
	room, _ := filesRoom(others)
	w.background.run(func() func() {
		read, err := w.core.attachment(file.path, encoding, max(room, 1))
		return func() {
			if err != nil {
				w.tellFile(fileFailure(err))
				return
			}
			*file = *read
		}
	})
}

// pickFiles lets the user choose files for the next question.
func (w *workspace) pickFiles() {
	c := w.chat()
	pattern := "*.png;*.jpg;*.jpeg;*.gif;*.webp;*.csv;*.md;*.markdown;*.txt;*.text;*.json;*.yaml;*.yml;*.xml;*.log;*.tsv;*.sql"
	paths, err := app.OpenFiles(app.OpenFileOptions{Title: tr("Attach image or text file"), AllowMultiple: true, Filters: []app.FileFilter{{Name: tr("Attach image or text file"), Pattern: pattern}}})
	if err != nil {
		w.report(err)
		return
	}
	w.attach(c, paths)
}

// pasteFiles adds what the clipboard has besides text. It reports false when that is nothing.
func (w *workspace) pasteFiles() bool {
	c := w.chat()
	if c.run != nil {
		return false
	}
	if paths, err := app.ClipboardFiles(); err == nil && len(paths) > 0 {
		w.attach(c, paths)
		return true
	}
	if text, err := app.ClipboardText(); err == nil && text != "" {
		return false
	}
	data, err := app.ClipboardImagePNG()
	if err != nil || len(data) == 0 {
		return false
	}
	if len(data) > 5<<20 {
		w.toast("Images must be 5 MB or smaller.")
		return true
	}
	file := &aiFile{Name: "image.png", Size: int64(len(data)), MediaType: "image/png", Data: base64.StdEncoding.EncodeToString(data)}
	file.decode()
	w.tellFile(c.addFile(w, file, "", nil))
	return true
}

// encodings are what a text can be in, by the names of the core.
var encodings = []struct{ id, label string }{{"", "Auto-detect"}, {"utf8", "UTF-8"}, {"gbk", "GBK / GB18030"}, {"utf16Le", "UTF-16 LE"}, {"utf16Be", "UTF-16 BE"}}

func encodingLabel(id string) string {
	for _, encoding := range encodings {
		if encoding.id == id {
			return tr(encoding.label)
		}
	}
	return id
}

func (f *aiFile) about(config *aiConfig, withEncoding bool) string {
	if f.unreadable(config) {
		return tr(unreadablePicture)
	}
	parts := []string{byteSize(int(f.Size))}
	if withEncoding && f.Encoding != "" {
		parts = append(parts, encodingLabel(f.Encoding))
	}
	if f.Truncated {
		parts = append(parts, tr("Truncated"))
	}
	return strings.Join(parts, " · ")
}

// declareFiles shows files as cards and returns what the user leaves of them.
func (w *workspace) declareFiles(files []*aiFile) []*aiFile {
	if len(files) == 0 {
		return files
	}
	gone := -1
	ui.Scroll().FillWidth().MaxHeight(112).PadX(4).Children(func() {
		ui.Flow().FillWidth().Gap(6).Children(func() {
			for i, file := range files {
				ui.KeyInt(i)
				if file.declare(w, files, true) {
					gone = i
				}
			}
		})
	})
	if gone >= 0 {
		return slices.Delete(slices.Clone(files), gone, gone+1)
	}
	return files
}

// declare shows a file as a card. With others it can be changed and removed.
func (f *aiFile) declare(w *workspace, others []*aiFile, draft bool) (removed bool) {
	config, _ := w.ai.settings.model()
	line, width := hairline, float32(240)
	if f.isPicture() {
		width = 176
	}
	if f.unreadable(config) {
		line = warning.WithAlpha(0.45)
	}
	ui.Row().Size(width, 48).Pad(5).Gap(8).Items(ui.Center).Radius(6).Border(1, line).Background(barFill).Children(func() {
		if f.picture != nil {
			label := tr("Preview attachment") + ": " + f.Name
			button := ui.ButtonBase(label).Size(36, 36).Shrink(0).Radius(4).Border(1, hairline).Background(paper).Center().Clip().Focus(focusLook()).Tooltip(label)
			button.Children(func() {
				scale := max(36/float32(f.picture.Width), 36/float32(f.picture.Height))
				ui.Image(*f.picture).Size(float32(f.picture.Width)*scale, float32(f.picture.Height)*scale).Shrink(0)
			})
			if button.Clicked() {
				f.viewing = true
			}
		} else {
			ui.Row().Size(36, 36).Shrink(0).Radius(4).Border(1, hairline).Background(paper).Center().Children(func() {
				icon, tint := lucide.FileText, mutedInk
				if f.isPicture() {
					icon = lucide.Image
				}
				if f.unreadable(config) {
					icon, tint = lucide.TriangleAlert, warning
				}
				ui.Icon(icon).Size(16, 16).Color(tint)
			})
		}
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
			ui.Text(f.Name).FontSize(11).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
				ui.Text(f.about(config, !draft)).FontSize(10).Color(mutedInk).Ellipsis().Basis(0).Grow(1)
				if draft && !f.isPicture() {
					f.declareEncoding(w, others)
				}
			})
		})
		if draft {
			removed = iconButton("Remove", lucide.X).Clicked()
		}
	})
	f.declareView()
	return removed
}

func (f *aiFile) declareEncoding(w *workspace, others []*aiFile) {
	chosen, ids := f.chosen, make([]string, len(encodings))
	for i, encoding := range encodings {
		ids[i] = encoding.id
	}
	label := func(id string) string {
		if id == "" {
			return encodingLabel("") + " · " + encodingLabel(f.Encoding)
		}
		return encodingLabel(id)
	}
	if ui.Select(&chosen, ids, label).Label(tr("Text encoding")).Width(104).Height(18).FontSize(9).Shrink(0).Changed() {
		w.reencode(w.chat(), others, f, chosen)
	}
}

// declareView shows a picture as large as it is, or as there is room for.
func (f *aiFile) declareView() {
	if !f.viewing {
		return
	}
	scale := min(1, 720/float32(f.picture.Width), 480/float32(f.picture.Height))
	dismissed, closed := dialog{name: f.path, title: f.Name, width: max(float32(f.picture.Width)*scale+48, 320)}.declare(func() {
		ui.Row().FillWidth().Center().Children(func() {
			ui.Image(*f.picture).Size(float32(f.picture.Width)*scale, float32(f.picture.Height)*scale)
		})
	}, nil)
	if dismissed || closed {
		f.viewing = false
	}
}

// droppedPaths are the files of a drop, without folders.
func droppedPaths(paths []string) []string {
	return slices.DeleteFunc(slices.Clone(paths), func(path string) bool {
		info, err := os.Stat(filepath.Clean(path))
		return err != nil || info.IsDir()
	})
}
