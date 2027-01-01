//! What closing the window does: the settings of it that the desktop client keeps for
//! itself, where it has them.

use serde::{Deserialize, Serialize};

use crate::session::Session;

#[derive(Serialize, Deserialize)]
pub(crate) struct WindowChoices {
    show_tray_icon: bool,
    minimize_to_tray_on_start: bool,
    quit_on_close: bool,
    /// The user has said what the close button does.
    close_action_prompted: bool,
}

impl Session {
    pub(crate) fn window_choices(&self) -> Result<WindowChoices, String> {
        self.run(|state| async move {
            let settings = state.storage.load_desktop_settings().await?;
            Ok(WindowChoices {
                show_tray_icon: settings.show_tray_icon,
                minimize_to_tray_on_start: settings.minimize_to_tray_on_start,
                quit_on_close: settings.quit_on_close,
                close_action_prompted: settings.close_action_prompted,
            })
        })
    }

    pub(crate) fn keep_window_choices(&self, choices: WindowChoices) -> Result<(), String> {
        self.run(|state| async move {
            let mut settings = state.storage.load_desktop_settings().await?;
            settings.show_tray_icon = choices.show_tray_icon;
            settings.minimize_to_tray_on_start = choices.minimize_to_tray_on_start;
            settings.quit_on_close = choices.quit_on_close;
            settings.close_action_prompted = choices.close_action_prompted;
            state.storage.save_desktop_settings(&settings).await
        })
    }
}
