package main

import (
	"bytes"
	"encoding/base64"
	"errors"
	"image"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// nacosCaptcha asks for the code the console of r-nacos shows in a picture, and then does
// again what the console refused.
type nacosCaptcha struct {
	workspace  *workspace
	connection string
	probed     func() // the server can do more now

	open    bool
	picture gfx.Bitmap
	code    string
	busy    bool
	failure string
	show    func(message string) // tells an error where the user was
	again   func()
}

// failed shows an error where the user is, or asks for the code when it is that one is
// wanted, and then does the work again.
func (c *nacosCaptcha) failed(err error, show func(message string), again func()) {
	if !strings.Contains(err.Error(), "[rnacosConsoleCaptchaRequired]") {
		show(err.Error())
		return
	}
	c.show, c.again = show, again
	c.fetch()
}

// fetch gets a new picture, or signs in where the console wants none.
func (c *nacosCaptcha) fetch() {
	c.busy, c.code, c.failure = true, "", ""
	type challenge struct {
		Required bool   `json:"required"`
		Image    string `json:"image"`
	}
	askNacos(c.workspace, "captcha", c.connection, nil, func(asked challenge, err error) {
		c.busy = false
		if err == nil && !asked.Required {
			c.submit()
			return
		}
		if err == nil {
			c.picture, err = captchaPicture(asked.Image)
		}
		if err != nil {
			c.open = false
			c.show(err.Error())
			return
		}
		c.open = true
	})
}

func captchaPicture(text string) (gfx.Bitmap, error) {
	if _, data, ok := strings.Cut(text, ","); ok && strings.HasPrefix(text, "data:") {
		text = data
	}
	data, err := base64.StdEncoding.DecodeString(text)
	if err == nil {
		var picture image.Image
		if picture, _, err = image.Decode(bytes.NewReader(data)); err == nil {
			return toBitmap(picture), nil
		}
	}
	return gfx.Bitmap{}, errors.New(tr("r-nacos did not return a verification image."))
}

func (c *nacosCaptcha) submit() {
	code := strings.TrimSpace(c.code)
	if c.open && code == "" {
		c.failure = tr("A verification code is required.")
		return
	}
	c.busy, c.failure = true, ""
	askNacos(c.workspace, "consoleLogin", c.connection, code, func(_ any, err error) {
		if c.busy = false; err != nil {
			if c.failure = err.Error(); !c.open {
				c.show(c.failure)
			}
			return
		}
		c.open = false
		c.probed()
		c.again()
	})
}

func (c *nacosCaptcha) declare() {
	if !c.open {
		return
	}
	refreshed, agreed := false, false
	dismissed, closed := dialog{title: tr("r-nacos console verification"), width: 448, fills: true}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Wrap(tr("Enter the r-nacos console verification code to read configuration types, descriptions, and history.")).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			ui.Row().FillWidth().Height(112).Shrink(0).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3)).Center().Children(func() {
				scale := min(110/float32(max(c.picture.Height, 1)), 410/float32(max(c.picture.Width, 1)))
				ui.Image(c.picture).Size(float32(c.picture.Width)*scale, float32(c.picture.Height)*scale)
			})
			ui.Column().FillWidth().Gap(6).Children(func() {
				ui.Text(tr("Verification code")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
				agreed = ui.TextField(&c.code, tr("Verification code"), tr("Enter the code shown above")).FillWidth().AutoFocus().Submitted()
			})
			if c.failure != "" {
				ui.Wrap(c.failure).FontSize(12).Color(danger).FillWidth()
			}
		})
	}, func() {
		ui.Spacer()
		refreshed = enabled(textButton(tr("Refresh code"), outlineButton, nil), !c.busy).Clicked()
		agreed = enabled(textButton(tr("Verify and continue"), primaryButton, nil), !c.busy).Clicked() || agreed
	})
	switch {
	case c.busy:
	case refreshed:
		ui.After(c.fetch)
	case agreed:
		ui.After(c.submit)
	case dismissed || closed:
		c.open = false
	}
}
