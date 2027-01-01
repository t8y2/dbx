package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/app"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
)

// What a page can ask for, as in dispatch of pluginHostBridge.ts. What belongs to this window
// and this computer is done here, and the core does the rest.

// The limits of pluginHostBridge.ts and plugin_file of the desktop client.
const (
	mostPageParams    = 2 << 20
	mostPageBinary    = 8 << 20
	mostPageSave      = 512 << 20
	mostPageImage     = 18 << 20
	pageChunk         = 1 << 20
	mostPageFiles     = 64
	mostPageQueries   = 4
	mostPageDownloads = 2
	clipboardPause    = time.Second
)

// pageCan says what this client does for a page. What is not in it, the page is to do without.
var pageCan = map[string]any{
	"openUrl": true, "clipboardWrite": true, "clipboardRead": true, "clipboardImageRead": true, "clipboardImageWrite": true,
	"workbenchTitle": true, "dataApi": true, "storage": true, "downloadFile": true, "connectionsApi": true, "connectionEditApi": true, "planApi": true, "schemaMetadataApi": true,
	"ai": true, "aiModelDiscovery": true, "aiCompletion": true, "aiReasoningEffort": true, "aiCompletionStream": true, "aiRecommendations": true,
	"fileTransfer": map[string]bool{"pick": true, "beginSave": true, "read": true, "drop": false, "folderExpansion": false},
}

// pageAsks is what a page is on, or has been allowed, since it was loaded.
type pageAsks struct {
	files     map[string]pageFile
	downloads map[string]context.CancelFunc
	denied    map[string]bool // the connections it may not read
	queries   int

	model pageModel

	clipboardAsked, clipboardAllowed bool
	clipboardRead                    time.Time
}

func (a *pageAsks) end() {
	if a.model.stop != nil {
		a.model.stop()
	}
	for _, stop := range a.downloads {
		stop()
	}
	for _, file := range a.files {
		if file.to != nil {
			_ = file.to.Close() // the page has not finished it, and is gone
		}
	}
}

// pageFile is a file that the user chose for a page, which only knows its handle.
type pageFile struct {
	path string
	to   *os.File // when it is written
}

// pageAnswer replies to a request.
type pageAnswer func(result any, err error)

type pageParams struct {
	Text         string          `json:"text"`
	Title        string          `json:"title"`
	URL          string          `json:"url"`
	ConnectionID string          `json:"connectionId"`
	Contribution string          `json:"contributionId"`
	Provider     string          `json:"providerId"`
	Context      map[string]any  `json:"context"`
	ForceNew     bool            `json:"forceNew"`
	Scoped       bool            `json:"scoped"`
	Data         *string         `json:"dataBase64"`
	ContentType  string          `json:"contentType"`
	FileName     string          `json:"fileName"`
	Name         string          `json:"name"`
	Multiple     bool            `json:"multiple"`
	Handle       string          `json:"handleId"`
	Offset       float64         `json:"offset"`
	Length       float64         `json:"length"`
	Download     string          `json:"downloadId"`
	Config       string          `json:"configId"`
	Model        string          `json:"model"`
	Prompt       string          `json:"prompt"`
	Request      string          `json:"requestId"`
	Source       json.RawMessage `json:"params"`
}

// request does what the page asks for, or has the core do it.
func (p *pluginView) request(message pageMessage) {
	load := p.loads
	answer := func(result any, err error) {
		if p.loads != load {
			return
		}
		reply := map[string]any{"type": "response", "id": message.ID}
		if err != nil {
			reply["error"] = err.Error()
		} else {
			reply["result"] = result
		}
		p.tell(reply)
	}
	var params pageParams
	// One of another type is none, and the core reads those it gets itself.
	_ = json.Unmarshal(message.Params, &params)
	if params.Data != nil {
		data, err := base64.StdEncoding.DecodeString(*params.Data)
		if err != nil {
			answer(nil, errors.New("Binary payload must be base64"))
			return
		}
		message.Data = data
	}
	if len(message.Params) > mostPageParams && message.Method != "host.copyImage" {
		answer(nil, errors.New("Plugin bridge request is too large"))
		return
	}
	if permission := pagePermissions[message.Method]; permission != "" && !p.may(permission) {
		answer(nil, fmt.Errorf("Plugin has not declared permission '%s'", permission))
		return
	}
	switch message.Method {
	case "host.getContext":
		answer(p.of.Context, nil)
	case "host.getTitle":
		answer(fullTitle(p), nil)
	case "host.setTitle":
		title := []rune(strings.TrimSpace(params.Title))
		p.name = string(title[:min(len(title), 256)])
		answer(nil, nil)
	case "host.openWorkbench":
		answer(nil, p.openAnother(params))
	case "host.reopenConnection":
		p.reconnect(params.ConnectionID, answer)
	case "host.listConnections", "host.getConnections":
		p.listConnections(message.Method, params.Scoped, answer)
	case "host.getConnectionEditFields", "host.openConnectionEdit":
		p.editConnection(message, answer)
	case "host.executeCommand":
		p.runCommand(message, answer)
	case "host.openFilesystem":
		answer(nil, p.openFiles(params))
	case "host.openUrl":
		p.askURL(params.URL, answer)
	case "host.copy":
		if params.Text == "" {
			answer(nil, errors.New("host.copy requires text"))
			return
		}
		answer(map[string]bool{"success": true}, app.SetClipboardText(params.Text))
	case "host.copyImage":
		if params.ContentType != "image/png" || len(message.Data) > mostPageImage {
			answer(nil, errors.New("host.copyImage only supports image/png of at most 18 MiB"))
			return
		}
		answer(map[string]bool{"success": true}, app.SetClipboardImage(message.Data))
	case "host.clipboardRead":
		p.askClipboard(answer, func() (any, error) {
			text, err := app.ClipboardText()
			if runes := []rune(text); len(runes) > mostPageParams {
				text = string(runes[:mostPageParams])
			}
			return map[string]string{"text": text}, err
		})
	case "host.clipboardReadImage":
		p.askClipboard(answer, readClipboardPicture)
	case "host.saveFile":
		p.saveFile(params.FileName, message.Data, answer)
	case "host.pickFiles":
		p.pickFiles(params.Multiple, answer)
	case "host.beginFileSave":
		p.beginSave(params.Name, answer)
	case "host.readFileChunk", "host.writeFileChunk", "host.finishFileSave", "host.closeFileHandle":
		p.useFile(message, params, answer)
	case "host.downloadFile":
		p.download(params, answer)
	case "host.cancelDownload":
		if stop := p.asks.downloads[params.Download]; stop != nil {
			stop()
		}
		answer(nil, nil)
	case "host.ai.generateText", "host.ai.generateTextStream":
		p.askModel(message, params, answer)
	case "host.ai.cancelGeneration":
		p.cancelModel(params.Request, answer)
	case "host.ai.openConversation":
		p.pass(message, func(result any, err error) {
			var opening aiOpening
			data, _ := result.(json.RawMessage)
			if err == nil {
				err = json.Unmarshal(data, &opening)
			}
			if err == nil {
				p.workspace.openTopic(opening)
			}
			answer(nil, err)
		})
	case "host.ai.setRecommendations":
		p.advise(message.Params, answer)
	case "host.ai.clearRecommendations":
		p.advise(json.RawMessage(`{"items": []}`), answer)
	case "host.queryData":
		p.askData(params.ConnectionID, func(err error) {
			if err == nil && p.asks.queries >= mostPageQueries {
				err = fmt.Errorf("At most %d data queries may run at once; wait for one to finish", mostPageQueries)
			}
			if err != nil {
				answer(nil, err)
				return
			}
			p.asks.queries++
			p.pass(message, func(result any, err error) {
				p.asks.queries--
				answer(result, err)
			})
		})
	case "backend.sendBinary":
		if len(message.Data) > mostPageBinary {
			answer(nil, errors.New("Plugin binary payload exceeds 8 MiB; chunk the transfer"))
			return
		}
		var of struct {
			Channel string `json:"channel"`
			Data    []byte `json:"dataBase64"`
		}
		_ = json.Unmarshal(message.Params, &of)
		of.Data = message.Data
		message.Params, _ = json.Marshal(of)
		p.pass(message, answer)
	default:
		p.pass(message, answer)
	}
}

// pagePermissions are what a plugin has to declare for what is done here. The core looks at
// those for what it does.
var pagePermissions = map[string]string{
	"host.getTitle": "host.workbench", "host.setTitle": "host.workbench", "host.openWorkbench": "host.workbench",
	"host.executeCommand": "host.workbench", "host.openFilesystem": "host.filesystem", "host.getConnections": readsConnections, "host.getConnectionEditFields": "host.connections:edit", "host.openConnectionEdit": "host.connections:edit",
	"host.clipboardRead": "host.clipboard:read", "host.clipboardReadImage": "host.clipboard:read",
	"host.queryData": readsData, "host.ai.generateText": "host.ai", "host.ai.generateTextStream": "host.ai",
}

// pass has the core answer.
func (p *pluginView) pass(message pageMessage, answer pageAnswer) {
	w, params := p.workspace, message.Params
	if len(params) == 0 {
		params = json.RawMessage("null")
	}
	asked := map[string]any{"plugin": p.of.Plugin, "method": message.Method, "params": params}
	w.background.run(func() func() {
		var result json.RawMessage
		err := w.core.call("plugins.request", asked, &result)
		return func() { answer(result, err) }
	})
}

func (p *pluginView) openAnother(params pageParams) error {
	if plugin := p.plugin(); plugin == nil || !slices.ContainsFunc(plugin.Manifest.Contributions, func(c pluginContribution) bool {
		return c.Type == "workbench" && c.ID == params.Contribution
	}) {
		return errors.New("Unknown workbench contribution")
	}
	if params.Context == nil {
		params.Context = map[string]any{}
	}
	if params.Context["workbenchId"] == nil {
		params.Context["workbenchId"] = randomID()
	}
	connection, _ := params.Context["connectionId"].(string)
	p.workspace.openPluginView(connection, pluginPlace{Plugin: p.of.Plugin, Contribution: params.Contribution, Context: params.Context}, params.ForceNew)
	return nil
}

func (p *pluginView) openFiles(params pageParams) error {
	plugin := p.plugin()
	if plugin == nil || !slices.ContainsFunc(plugin.Manifest.Contributions, func(c pluginContribution) bool {
		return c.Type == "filesystem-provider" && c.ID == params.Provider
	}) {
		return errors.New("Unknown filesystem provider")
	}
	connection, _ := params.Context["connectionId"].(string)
	uri, _ := params.Context["uri"].(string)
	p.workspace.openFiles(connection, filesPlace{p.of.Plugin, params.Provider, uri})
	return nil
}

// reconnect opens a connection of the plugin anew.
func (p *pluginView) reconnect(id string, answer pageAnswer) {
	w := p.workspace
	if connection := w.connection(id); connection == nil || connection.DatabaseType != pluginDatabase || connection.PluginID != p.of.Plugin {
		answer(nil, errors.New("Connection is not one of this plugin"))
		return
	}
	w.background.run(func() func() {
		err := w.core.call("connections.reconnect", connectionRef{id}, new(any))
		return func() {
			w.noteOpenConnections()
			answer(map[string]bool{"ok": true}, err)
		}
	})
}

const readsConnections = "host.connections:read"

// listConnections tells the connections, all of them or those of the plugin, without an
// address or a user.
func (p *pluginView) listConnections(method string, scoped bool, answer pageAnswer) {
	w := p.workspace
	all := p.may(readsConnections) && (method == "host.getConnections" || !scoped)
	if !all && !p.may("host.workbench") {
		answer(nil, errors.New("Plugin has not declared permission 'host.workbench'"))
		return
	}
	found := []map[string]any{}
	for i := range w.connections {
		c := &w.connections[i]
		if !all && (c.DatabaseType != pluginDatabase || c.PluginID != p.of.Plugin) {
			continue
		}
		titles := []string{}
		for _, tab := range w.tabs {
			if page, ok := tab.(*pluginView); ok && page.at.ConnectionID == c.ID {
				titles = append(titles, fullTitle(page))
			}
		}
		open := slices.Contains(w.open, c.ID)
		found = append(found, map[string]any{
			"id": c.ID, "name": c.Name, "dbType": c.DatabaseType, "dialect": c.DatabaseType, "databaseType": c.DatabaseType, "connected": open, "isConnected": open,
			"readOnly": c.ReadOnly || c.Decoded, "database": c.Database, "schema": c.DefaultSchema, "providerId": c.Provider, "connectionType": c.ProviderType, "workbenchTitles": titles,
		})
	}
	answer(found, nil)
}

// askClipboard reads the clipboard for a page, which the user is asked once and which it can
// do once in a while only.
func (p *pluginView) askClipboard(answer pageAnswer, read func() (any, error)) {
	asks := &p.asks
	if time.Since(asks.clipboardRead) < clipboardPause {
		answer(nil, errors.New("Clipboard read rate limit exceeded; retry in a moment"))
		return
	}
	asks.clipboardRead = time.Now()
	then := func() {
		asks.clipboardRead = time.Now()
		if !asks.clipboardAllowed {
			answer(nil, errors.New("Clipboard read was denied for this plugin session"))
			return
		}
		answer(read())
	}
	if asks.clipboardAsked {
		then()
		return
	}
	asks.clipboardAsked = true
	p.questions = append(p.questions, pageQuestion{
		title: tr("Clipboard Read Request"), agree: tr("Allow"),
		text: trf("\"%s\" wants to read the system clipboard. Its workbench will receive the current clipboard content (possibly passwords or tokens you copied). Allow clipboard reads for this session?", p.plugin().Manifest.Name),
		answer: func(agreed bool) {
			asks.clipboardAllowed = agreed
			then()
		},
	})
}

func readClipboardPicture() (any, error) {
	picture, err := app.ClipboardImagePNG()
	if err != nil {
		return nil, err
	}
	if len(picture) > mostPageImage || len(picture) < 24 {
		return nil, errors.New("Clipboard image exceeds the 18 MiB upload limit")
	}
	side := func(at int) int {
		return int(picture[at])<<24 | int(picture[at+1])<<16 | int(picture[at+2])<<8 | int(picture[at+3])
	}
	return map[string]any{"contentType": "image/png", "dataBase64": picture, "width": side(16), "height": side(20)}, nil
}

var notInPageFile = regexp.MustCompile("[\x00-\x1f<>:\"|?*]+")

// pageFileName is a name for a file that a page proposes, without a place.
func pageFileName(name string) string {
	name = strings.TrimSpace(notInPageFile.ReplaceAllString(name[strings.LastIndexAny(name, `/\`)+1:], ""))
	if name == "" || name == "." || name == ".." {
		return "download.bin"
	}
	return name
}

// askWhere asks the user where a file of a page goes.
func (p *pluginView) askWhere(name string, then func(path string)) {
	name = pageFileName(name)
	options := app.SaveFileOptions{SuggestedName: name}
	if extension := strings.TrimPrefix(filepath.Ext(name), "."); extension != "" {
		options.DefaultExtension, options.Filters = extension, []app.FileFilter{{Name: strings.ToUpper(extension), Pattern: "*." + extension}}
	}
	p.workspace.outside.Post(func() {
		path, ok := p.workspace.askForFile(options)
		if !ok {
			path = ""
		}
		then(path)
	})
}

func (p *pluginView) saveFile(name string, data []byte, answer pageAnswer) {
	if data == nil || len(data) > mostPageSave {
		answer(nil, errors.New("host.saveFile requires transferred binary data or dataBase64 of at most 512 MiB"))
		return
	}
	p.askWhere(name, func(path string) {
		if path == "" {
			answer(nil, nil)
			return
		}
		p.workspace.background.run(func() func() {
			err := os.WriteFile(path, data, 0o666)
			return func() { answer(map[string]string{"path": path}, err) }
		})
	})
}

func (p *pluginView) pickFiles(several bool, answer pageAnswer) {
	p.workspace.outside.Post(func() {
		paths, err := app.OpenFiles(app.OpenFileOptions{AllowMultiple: several})
		if err != nil && !errors.Is(err, app.ErrCanceled) {
			answer(nil, err)
			return
		}
		files := []map[string]any{}
		for _, path := range paths {
			info, err := os.Stat(path)
			if err != nil || info.IsDir() {
				continue
			}
			kind, _, _ := strings.Cut(mime.TypeByExtension(filepath.Ext(path)), ";")
			if kind == "" {
				kind = "application/octet-stream"
			}
			files = append(files, map[string]any{"handleId": p.keepFile(pageFile{path: path}), "name": filepath.Base(path), "size": info.Size(), "contentType": kind})
		}
		answer(map[string]any{"files": files}, nil)
	})
}

func (p *pluginView) keepFile(file pageFile) string {
	id := randomID()
	p.asks.files[id] = file
	return id
}

func (p *pluginView) beginSave(name string, answer pageAnswer) {
	asks, load := &p.asks, p.loads
	p.askWhere(name, func(path string) {
		switch {
		case p.loads != load:
			return
		case path == "":
			answer(nil, nil)
			return
		case len(asks.files) >= mostPageFiles:
			answer(nil, fmt.Errorf("too many open plugin file handles (max %d)", mostPageFiles))
			return
		}
		file, err := os.Create(path)
		if err != nil {
			answer(nil, err)
			return
		}
		answer(map[string]any{"handleId": p.keepFile(pageFile{path, file}), "chunkBytes": pageChunk}, nil)
	})
}

// useFile reads, writes or closes a file that the user has chosen.
func (p *pluginView) useFile(message pageMessage, params pageParams, answer pageAnswer) {
	file, ok := p.asks.files[params.Handle]
	offset := int64(params.Offset)
	length := min(int64(params.Length), mostPageBinary)
	if length == 0 {
		length = pageChunk
	}
	reads := message.Method == "host.readFileChunk"
	closes := message.Method == "host.finishFileSave" || message.Method == "host.closeFileHandle"
	switch {
	case !ok:
		answer(nil, errors.New("unknown plugin file handle"))
		return
	case offset < 0 || length < 0 || len(message.Data) > mostPageBinary:
		answer(nil, errors.New("the part of the file is invalid"))
		return
	case !closes && reads == (file.to != nil):
		answer(nil, errors.New("the handle is for the other direction"))
		return
	}
	if closes {
		delete(p.asks.files, params.Handle)
	}
	p.workspace.background.run(func() func() {
		var result any
		var err error
		switch {
		case reads:
			result, err = readChunk(file.path, offset, length)
		case !closes:
			_, err = file.to.WriteAt(message.Data, offset)
			result = map[string]int64{"written": int64(len(message.Data)), "nextOffset": offset + int64(len(message.Data))}
		case file.to != nil:
			err = errors.Join(file.to.Sync(), file.to.Close())
		}
		return func() { answer(result, err) }
	})
}

func readChunk(path string, offset, length int64) (any, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if offset > info.Size() {
		return nil, errors.New("read offset beyond end of file")
	}
	data := make([]byte, min(length, info.Size()-offset))
	n, err := file.ReadAt(data, offset)
	if err != nil && err != io.EOF {
		return nil, err
	}
	return map[string]any{"dataBase64": data[:n], "length": n, "eof": offset+int64(n) >= info.Size()}, nil
}

// download writes a file that the program of the plugin has piece by piece:
// download_plugin_file of the desktop client.
func (p *pluginView) download(params pageParams, answer pageAnswer) {
	asks, id := &p.asks, params.Download
	var source map[string]any
	if err := json.Unmarshal(params.Source, &source); err != nil || source == nil || id == "" {
		answer(nil, errors.New("Download params must be an object, with a download ID"))
		return
	}
	if asks.downloads[id] != nil || len(asks.downloads) >= mostPageDownloads {
		answer(nil, errors.New("Too many active downloads or duplicate download ID"))
		return
	}
	ctx, stop := context.WithCancel(context.Background())
	asks.downloads[id] = stop
	source["downloadId"] = id
	done := func(result any, err error) {
		stop()
		delete(asks.downloads, id)
		answer(result, err)
	}
	w, plugin := p.workspace, p.of.Plugin
	p.askWhere(params.FileName, func(path string) {
		if path == "" || ctx.Err() != nil {
			done(nil, nil)
			return
		}
		w.background.run(func() func() {
			call := func(method string, params, result any) error {
				return w.core.call("plugins.request", map[string]any{"plugin": plugin, "method": "backend.invoke",
					"params": map[string]any{"method": "filesystem/download/" + method, "params": params, "timeoutMs": 120_000}}, result)
			}
			err := downloadTo(ctx, path, source, call, func(sent, total int64) {
				w.background.post(func() {
					p.tell(map[string]any{"type": "event", "method": "host.download.progress", "params": map[string]any{"downloadId": id, "sent": sent, "total": total}})
				})
			})
			return func() {
				if ctx.Err() != nil {
					done(nil, nil)
					return
				}
				done(map[string]string{"path": path}, err)
			}
		})
	})
}

// downloadTo puts the pieces beside the file, which is replaced when all of them are there.
func downloadTo(ctx context.Context, path string, source map[string]any, call func(method string, params, result any) error, progress func(sent, total int64)) (err error) {
	to, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*.part")
	if err != nil {
		return err
	}
	defer func() {
		_ = to.Close()
		_ = os.Remove(to.Name()) // it has another name by now if all went well
	}()
	which := map[string]any{"downloadId": source["downloadId"], "connectionId": source["connectionId"], "providerId": source["providerId"]}
	defer func() { _ = call("close", which, new(any)) }() // the plugin lets go of it in any case
	var file struct {
		Size int64 `json:"size"`
	}
	if err := errors.Join(call("open", source, &file), ctx.Err()); err != nil {
		return err
	}
	for sent, done := int64(0), false; !done; {
		var piece struct {
			Data []byte `json:"dataBase64"`
			Done *bool  `json:"done"`
		}
		if err := errors.Join(call("read", which, &piece), ctx.Err()); err != nil {
			return err
		}
		if piece.Done == nil || len(piece.Data) > pageChunk || len(piece.Data) == 0 && !*piece.Done {
			return errors.New("The plugin sent an invalid piece of the download")
		}
		if _, err := to.Write(piece.Data); err != nil {
			return err
		}
		sent, done = sent+int64(len(piece.Data)), *piece.Done
		progress(sent, file.Size)
		if done && source["archive"] != true && sent != file.Size {
			return errors.New("Plugin download size does not match object metadata")
		}
	}
	if err := errors.Join(to.Sync(), to.Chmod(0o644), to.Close()); err != nil {
		return err
	}
	return os.Rename(to.Name(), path)
}

// askURL opens an address in the browser, if the plugin has declared its site and the user
// agrees: permittedPluginUrl.
func (p *pluginView) askURL(address string, answer pageAnswer) {
	parsed, err := url.Parse(address)
	if err != nil || len(address) > 4096 || parsed.Scheme != "https" && parsed.Scheme != "http" || parsed.Host == "" || parsed.User != nil ||
		strings.ContainsFunc(address, func(r rune) bool { return r <= ' ' || r == 0x7f || r == '\\' }) {
		answer(nil, errors.New("Invalid plugin URL"))
		return
	}
	if !p.may("host.openUrl:" + parsed.Scheme + "://" + strings.ToLower(parsed.Host)) {
		answer(nil, errors.New("Plugin URL origin is not declared in host.openUrl permissions"))
		return
	}
	if len(p.questions) > 0 {
		answer(nil, errors.New("A plugin request is already awaiting consent"))
		return
	}
	p.questions = append(p.questions, pageQuestion{
		title: tr("Open external URL"), text: trf("Plugin %s wants to open this URL in your browser.", p.plugin().Manifest.Name), detail: parsed.String(), agree: tr("Open URL in browser"),
		answer: func(agreed bool) {
			if agreed {
				p.workspace.openURL(parsed.String())
			}
			answer(map[string]bool{"opened": agreed}, nil)
		},
	})
}

// introduce tells the page where it is, once it listens.
func (p *pluginView) introduce() {
	p.shown = true
	p.tell(map[string]any{
		"type": "init", "pluginId": p.of.Plugin, "contributionId": p.of.Contribution, "locale": language.Code(), "theme": p.theme.message(),
		"permissions": p.plugin().Manifest.Permissions, "context": p.of.Context, "capabilities": pageCan,
	})
	if p.may("host.ai") {
		p.advise(nil, func(any, error) {}) // it is not for the page to hear of
	}
}
