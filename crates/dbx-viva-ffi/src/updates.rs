//! What is new in DBX. Nothing here downloads or installs a version: dbx-core only says
//! which one is the latest, and what changed in it.

use dbx_core::DownloadSource;
use dbx_core::changelog::{self, ChangelogIndex, ChangelogRelease};
use dbx_core::update::{self, UpdateChannel, UpdateInfo};
use serde::Deserialize;

use crate::session::{Session, dbx_version};

#[derive(Deserialize)]
pub(crate) struct UpdateCheck {
    locale: String,
    channel: UpdateChannel,
}

#[derive(Deserialize)]
pub(crate) struct Changes {
    locale: String,
    #[serde(default)]
    tag: String,
}

impl Session {
    pub(crate) fn current_version(&self) -> Result<&'static str, String> {
        Ok(dbx_version())
    }

    pub(crate) fn latest_release(&self, check: UpdateCheck) -> Result<UpdateInfo, String> {
        self.run(|_| async move {
            let release =
                update::fetch_latest_release_for_channel(&check.locale, DownloadSource::default(), check.channel)
                    .await?;
            Ok(update::build_update_info(release, dbx_version()))
        })
    }

    pub(crate) fn releases(&self, changes: Changes) -> Result<ChangelogIndex, String> {
        self.run(|_| async move { changelog::fetch_changelog_index(&changes.locale).await })
    }

    pub(crate) fn release_changes(&self, changes: Changes) -> Result<ChangelogRelease, String> {
        self.run(|_| async move { changelog::fetch_changelog_release(&changes.locale, &changes.tag).await })
    }
}
