package main

import (
	"cmp"
	"fmt"
	"runtime"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
)

// onMac says that the keys are those of a Mac. Tests change it.
var onMac = runtime.GOOS == "darwin"

// The shortcuts of shortcutRegistry.ts that are others on a Mac, not only with Command in
// place of Control.
func closeOthersKeys() gfx.Modifiers {
	if onMac {
		return alt | gfx.ModifierMeta
	}
	return shift | alt
}

func goToLineKeys() gfx.Modifiers {
	if onMac {
		return alt | gfx.ModifierMeta
	}
	return control
}

// quickKeys are the keys that choose a category of the quick open (GlobalSearchCategoryBar.vue).
func quickKeys() string {
	if onMac {
		return fmt.Sprintf("⌘1–%d", quickCategories)
	}
	return fmt.Sprintf("Ctrl+1–%d", quickCategories)
}

// keyParts are the keys of a chord as shortcutRegistry.ts writes it, "Shift+Mod+F", in the
// order a hint has them. Mod is Command on a Mac and Control elsewhere.
func keyParts(chord string) []string {
	parts := strings.Split(chord, "+")
	if last := len(parts) - 1; last > 1 && !onMac {
		order := map[string]int{"Shift": 1, "Alt": 2}
		slices.SortStableFunc(parts[:last], func(a, b string) int { return cmp.Compare(order[a], order[b]) })
	}
	return parts
}

var macKeys = map[string]string{"Mod": "⌘", "Alt": "⌥", "Shift": "⇧", "Ctrl": "⌃", "Delete": "⌦", "Enter": "↵"}
var otherKeys = map[string]string{"Mod": "Ctrl", "Delete": "Del", "Enter": "↵"}

// keyCaps are the names of the keys of a chord (shortcutKeyLabel).
func keyCaps(chord string) []string {
	names := otherKeys
	if onMac {
		names = macKeys
	}
	parts := keyParts(chord)
	for i, part := range parts {
		parts[i] = cmp.Or(names[part], part)
	}
	return parts
}

// keyHint is a chord as most hints show it (formatShortcutDisplay).
func keyHint(chord string) string {
	if onMac {
		return strings.Join(keyCaps(chord), " ")
	}
	return strings.Join(keyCaps(chord), " + ")
}

// keyWords is a chord as the hints of the result show it (formatShortcut).
func keyWords(chord string) string {
	primary := "Ctrl"
	if onMac {
		primary = "Cmd"
	}
	return strings.Replace(strings.Join(keyParts(chord), "+"), "Mod", primary, 1)
}
