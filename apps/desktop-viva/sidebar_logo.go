package main

import (
	"bytes"
	"embed"
	"image"
	_ "image/png"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// logos are the web client's public/icons/database, 38 pixels wide.
//
//go:embed logos
var logos embed.FS

// logoNames are the logos not called as the database type is, from
// databaseIconAssets.ts.
var logoNames = map[string]string{
	"postgresql": "postgres", "sqlite_worker": "sqlite", "mongodb_legacy": "mongodb", "oracle_10g": "oracle",
	"oracle_legacy": "oracle", "oci": "oracle", "oceanbase_oracle": "oceanbase", "dameng": "dm", "prestosql": "presto",
	"argo": "hive", "transwarp": "transwarp-inceptor", "transwarp_inceptor": "transwarp-inceptor", "spark": "spark-logo",
	"kylin": "apache_kylin", "ignite": "apache_ignite", "ignite3": "apache_ignite", "cloudflare_d1": "cloudflare-d1",
	"gbase8a": "gbase", "gbase8c": "gbase", "gbase8s": "gbase", "polardb_postgres": "polardb", "etcd2": "etcd", "etcd_v2": "etcd",
	"mq": "pulsar", "cache": "iris", "influxdb3": "influxdb", "jdbc": "jdbcx", "sqlserver_legacy": "sqlserver",
	"nebula_v3": "nebula",
}

// logoKey is a logo, in colour or as it is for a closed connection.
type logoKey struct {
	name string
	open bool
}

var logoIcons = map[logoKey]*gfx.Icon{}

// logo is the logo of a database type, or nil when it has none.
func logo(databaseType string, open bool) *gfx.Icon {
	name := strings.NewReplacer("-", "_", " ", "_").Replace(strings.ToLower(databaseType))
	if other, ok := logoNames[name]; ok {
		name = other
	}
	key := logoKey{name, open}
	icon, known := logoIcons[key]
	if !known {
		icon = readLogo(key)
		logoIcons[key] = icon
	}
	return icon
}

func readLogo(key logoKey) *gfx.Icon {
	data, err := logos.ReadFile("logos/" + key.name + ".png")
	if err != nil {
		return nil
	}
	decoded, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil
	}
	size := decoded.Bounds().Size()
	bitmap := toBitmap(decoded)
	bitmap.ID = 0x6c6f676f<<32 | uint64(len(logoIcons))
	if !key.open {
		for i := 0; i < len(bitmap.Pix); i += 4 {
			fade(bitmap.Pix[i : i+4])
		}
	}
	return &gfx.Icon{ViewBox: float32(size.X), ViewHeight: float32(size.Y), Bitmap: &bitmap}
}

// fade is the web client's saturate(0.5) and opacity(0.7) of a premultiplied
// BGRA pixel.
func fade(pixel []byte) {
	blue, green, red := float32(pixel[0]), float32(pixel[1]), float32(pixel[2])
	gray := 0.213*red + 0.715*green + 0.072*blue
	for i, value := range []float32{blue, green, red} {
		pixel[i] = byte(0.7*(gray+value)/2 + 0.5)
	}
	pixel[3] = byte(0.7*float32(pixel[3]) + 0.5)
}

// declareLogo is the icon of a connection. Logos have a margin of their own, so they
// are larger than the other icons and reach over their place.
func (s *sidebar) declareLogo(n *treeNode) {
	connection := s.workspace.connection(n.at.ConnectionID)
	open := s.connected(n)
	var icon *gfx.Icon
	if connection != nil && connection.DatabaseType == pluginDatabase {
		kind := pluginConnectionKind(connection.PluginID, connection.Provider, "")
		if provider := s.workspace.plugins.provider(&kind); provider != nil {
			s.workspace.pluginMark(connection.PluginID, provider.icon(), 14)
			return
		}
	}
	if connection != nil {
		if icon = logo(connection.DriverProfile, open); icon == nil {
			icon = logo(connection.DatabaseType, open)
		}
	}
	if icon == nil {
		ui.Icon(lucide.Database).Size(14, 14).Shrink(0).Color(yellow)
		return
	}
	ui.Slot().Size(14, 14).Shrink(0).Draw(func(d *ui.DrawContext) {
		const size = 14 * 1.35
		inset := (size - d.Rect.Width) / 2
		d.Canvas.DrawIcon(*icon, gfx.Rect{X: d.Rect.X - inset, Y: d.Rect.Y - inset, Width: size, Height: size}, ink)
	})
}
