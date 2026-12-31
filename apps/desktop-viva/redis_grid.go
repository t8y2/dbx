package main

import (
	"cmp"
	"errors"
	"fmt"
	"slices"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const keyGridPage = 20

// keyGrid shows the start of the values of the keys that are listed, a few at a time
// (RedisKeyGridDialog.vue).
type keyGrid struct {
	open    bool
	keys    []*redisKey
	page    int
	loads   int
	loading bool
	failure string
	found   map[string]redisMetadata

	measuring int              // counts, so that an answer after a cancel is dropped
	measured  map[string]int64 // the bytes of the keys of the page, nil until asked for
	measures  bool
}

func (g *keyGrid) begin(p *redisPage) {
	*g = keyGrid{open: true, keys: p.keys.shown, loads: g.loads}
	g.load(p)
}

func (g *keyGrid) pages() int { return max((len(g.keys)+keyGridPage-1)/keyGridPage, 1) }

func (g *keyGrid) load(p *redisPage) {
	g.loads++
	g.forgetMemory()
	g.loading, g.failure, g.found = true, "", nil
	w, load := p.workspace, g.loads
	request := struct {
		redisKeys
		Previews bool `json:"previews"`
	}{redisKeys{redisPlaceOf(p.at), nil}, true}
	for _, key := range g.rows() {
		request.Keys = append(request.Keys, key.Raw)
	}
	w.background.run(func() func() {
		var found []redisMetadata
		err := w.core.readRedisMetadata(request, &found)
		return func() {
			if g.loads != load {
				return
			}
			g.loading, g.found = false, map[string]redisMetadata{}
			if err != nil {
				g.failure = err.Error()
			}
			for _, entry := range found {
				g.found[entry.Raw] = entry
			}
		}
	})
}

func (g *keyGrid) forgetMemory() {
	g.measuring++
	g.measures, g.measured = false, nil
}

var errKeyMemory = errors.New("MEMORY USAGE returned an invalid byte count.")

// measure asks for the memory of the keys of the page, one after the other: the server
// looks into each, and what was cancelled asks for no more.
func (g *keyGrid) measure(p *redisPage) {
	g.forgetMemory()
	g.measures, g.failure = true, ""
	g.measureNext(p, g.rows(), map[string]int64{})
}

func (g *keyGrid) measureNext(p *redisPage, left []*redisKey, sizes map[string]int64) {
	if len(left) == 0 {
		g.measures, g.measured = false, sizes
		return
	}
	w, run, raw := p.workspace, g.measuring, left[0].Raw
	place := redisPlaceOf(p.at)
	w.background.run(func() func() {
		var answer struct {
			Value *int64 `json:"value"`
		}
		err := w.core.call("redis.run", struct {
			redisPlace
			Command string `json:"command"`
		}{place, "MEMORY USAGE " + rawArgument(raw)}, &answer)
		return func() {
			if g.measuring != run || !g.open {
				return
			}
			if err == nil && answer.Value != nil && *answer.Value < 0 {
				err = errKeyMemory
			}
			if err != nil {
				g.measures, g.failure = false, err.Error()
				return
			}
			if answer.Value != nil { // a key that is gone has none
				sizes[raw] = *answer.Value
			}
			g.measureNext(p, left[1:], sizes)
		}
	})
}

// listed is the page, with what takes most first once that is known.
func (g *keyGrid) listed() []*redisKey {
	rows := g.rows()
	if g.measured == nil {
		return rows
	}
	size := func(key *redisKey) int64 {
		if bytes, known := g.measured[key.Raw]; known {
			return bytes
		}
		return -1
	}
	rows = slices.Clone(rows)
	slices.SortStableFunc(rows, func(a, b *redisKey) int { return cmp.Compare(size(b), size(a)) })
	return rows
}

func (g *keyGrid) declareMemory(p *redisPage) {
	ui.Row().FillWidth().Shrink(0).Gap(8).Items(ui.Center).Children(func() {
		text := "Analyze page memory"
		if g.measures {
			text = "Cancel"
		}
		if enabled(xsButton(text, nil), !g.loading && len(g.keys) > 0).Clicked() {
			ui.After(func() {
				if g.measures {
					g.forgetMemory()
				} else {
					g.measure(p)
				}
			})
		}
		if g.measured != nil {
			total := int64(0)
			for _, bytes := range g.measured {
				total += bytes
			}
			ui.Text(trf("This page: about %s bytes for %d keys", grouped(int(total)), len(g.measured))).FontSize(12).Color(mutedInk)
		}
	})
}

func (g *keyGrid) rows() []*redisKey {
	start := g.page * keyGridPage
	return g.keys[start:min(start+keyGridPage, len(g.keys))]
}

func (g *keyGrid) turn(p *redisPage, by int) {
	g.page += by
	g.load(p)
}

func (g *keyGrid) declare(p *redisPage) {
	if !g.open {
		return
	}
	dismissed, closed := dialog{title: tr("Key-value grid"), width: 896, height: min(p.workspace.height*0.85, 700)}.declare(func() {
		ui.Column().FillWidth().FillHeight().Gap(12).PadBottom(16).Children(func() {
			ui.Wrap(tr("Only loaded keys matching the filter are shown. Previews read the start of up to 20 strings per page. Open key details for other types.")).
				FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			if !p.readOnly() && !p.keys.cluster() {
				g.declareMemory(p)
			}
			if g.failure != "" {
				ui.Wrap(g.failure).FontSize(12).Color(danger).FillWidth()
			}
			g.declareTable()
			ui.Row().FillWidth().Height(28).Shrink(0).Gap(8).Items(ui.Center).Children(func() {
				if enabled(xsButton("Refresh", &lucide.RefreshCw), !g.loading).Clicked() {
					ui.After(func() { g.load(p) })
				}
				ui.Spacer()
				ui.Text(trf("%d keys loaded", len(g.keys))).FontSize(12).Color(mutedInk)
				if enabled(squareButton(tr("Previous page"), lucide.ChevronLeft).Size(28, 28), g.page > 0).Clicked() {
					ui.After(func() { g.turn(p, -1) })
				}
				ui.Text(fmt.Sprintf("%d / %d", g.page+1, g.pages())).FontSize(12).Color(ink)
				if enabled(squareButton(tr("Next page"), lucide.ChevronRight).Size(28, 28), g.page+1 < g.pages()).Clicked() {
					ui.After(func() { g.turn(p, 1) })
				}
			})
		})
	}, nil)
	if dismissed || closed {
		g.open = false
		g.forgetMemory()
	}
}

func (g *keyGrid) declareTable() {
	line := func(key, kind, value, bytes, expiry func()) {
		ui.Column().Basis(0).Grow(3).MinWidth(0).PadX(12).Children(key)
		ui.Column().Width(96).Shrink(0).PadX(8).Children(kind)
		ui.Column().Basis(0).Grow(5).MinWidth(0).PadX(8).Children(value)
		if g.measured != nil {
			ui.Row().Width(128).Shrink(0).PadX(8).Justify(ui.End).Children(bytes)
		}
		ui.Row().Width(112).Shrink(0).PadX(12).Justify(ui.End).Children(expiry)
	}
	ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Radius(6).Border(1, hairline).Children(func() {
		heading := func(text string) func() {
			return func() { ui.Text(tr(text)).FontSize(12).Weight(gfx.WeightSemibold).Color(mutedInk) }
		}
		bytes := func() {
			ui.Text(tr("Est. bytes") + " ↓").FontSize(12).Weight(gfx.WeightSemibold).Color(mutedInk)
		}
		ui.Row().FillWidth().Height(32).Shrink(0).Items(ui.Center).Background(muted).Children(func() {
			line(heading("Key"), heading("Type"), heading("Value"), bytes, heading("TTL (seconds)"))
		})
		ui.KeyInt(g.page)
		ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
			for i, key := range g.listed() {
				ui.KeyInt(i)
				entry, known := g.found[key.Raw]
				ui.Row().FillWidth().Height(33).Shrink(0).Items(ui.Center).DrawOver(drawLowerEdge).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.5))).Children(func() {
					cell := func(text string, mono bool, tint gfx.Color) func() {
						return func() {
							label := ui.Text(text).FontSize(12).Color(tint).Ellipsis().EllipsisTooltip(true)
							if mono {
								label.Mono()
							}
						}
					}
					value, tint := "—", mutedInk
					switch {
					case g.loading:
						value = "…"
					case entry.Preview != nil:
						value, tint = onOneLine(displayBytes(entry.Preview.bytes())), ink
						if value == "" {
							value, tint = tr("Empty string"), mutedInk
						}
					}
					expiry := "—"
					switch {
					case entry.Type == "none":
						expiry = "expired"
					case known && entry.TTL == noExpiry:
						expiry = tr("no expiry")
					case known && entry.TTL >= 0:
						expiry = fmt.Sprint(entry.TTL)
					}
					bytes := "—"
					if size, known := g.measured[key.Raw]; known {
						bytes = grouped(int(size))
					}
					line(cell(key.Display, true, ink), cell(firstText(entry.Type, key.Type), false, mutedInk), cell(value, tint == ink, tint), cell(bytes, false, ink), cell(expiry, false, ink))
				})
			}
		})
	})
}
