package main

// declareWindowSettings has the settings of the tray, which count with Apply.
func (w *workspace) declareWindowSettings() {
	choices := &w.settings.draft.window
	switchCard("Show tray/menu bar icon", "When disabled, no icon is shown, but closing the window still hides DBX in the background as before.", &choices.TrayIcon)
	settingCard("Start minimized to tray", "Keep the main window hidden on the next launch. Requires Show tray icon.", func() {
		enabled(settingSwitch("Start minimized to tray", &choices.StartHidden, 32, 18), choices.TrayIcon)
	})
	switchCard("Quit when closing window", "When enabled, clicking the close button exits DBX completely instead of hiding it to the tray. You can change this later in Appearance settings.", &choices.QuitOnClose)
}
