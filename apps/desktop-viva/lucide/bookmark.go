package lucide

import "github.com/vivaui/viva/gfx"

// bookmark is a compiled vector icon.
var Bookmark = gfx.Icon{
	ViewBox: 24.0,
	Stroke:  2.0,
	Cap:     gfx.CapRound,
	Join:    gfx.JoinRound,
	Commands: []gfx.PathCommand{
		gfx.MoveTo(17.0, 3.0),
		gfx.CubicTo(18.1046, 3.0, 19.0, 3.89543, 19.0, 5.0),
		gfx.LineTo(19.0, 20.0),
		gfx.CubicTo(18.9998, 20.3574, 18.809, 20.6876, 18.4994, 20.8662),
		gfx.CubicTo(18.1899, 21.0447, 17.8086, 21.0446, 17.5, 20.866),
		gfx.LineTo(12.992, 18.29),
		gfx.CubicTo(12.3771, 17.9386, 11.6229, 17.9386, 11.008, 18.29),
		gfx.LineTo(6.5, 20.866),
		gfx.CubicTo(6.19136, 21.0446, 5.81008, 21.0447, 5.50056, 20.8662),
		gfx.CubicTo(5.19104, 20.6876, 5.00019, 20.3574, 5.0, 20.0),
		gfx.LineTo(5.0, 5.0),
		gfx.CubicTo(5.0, 3.89543, 5.89543, 3.0, 7.0, 3.0),
		gfx.ClosePath(),
	},
}
