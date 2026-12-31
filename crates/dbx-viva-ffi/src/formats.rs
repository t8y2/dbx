//! How the columns of tables are displayed, which the interface shares with the other DBX
//! clients: `columnFormatters` and `customColumnFormatters` of settingsStore.ts.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::session::Session;
use crate::settings::change_editor_settings;

/// What to set by its key; null removes it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FormatChanges {
    #[serde(default)]
    columns: Map<String, Value>,
    #[serde(default)]
    templates: Map<String, Value>,
}

/// All formats after a change, another client's too.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Formats {
    column_formatters: Map<String, Value>,
    custom_column_formatters: Map<String, Value>,
}

#[derive(Serialize)]
pub(crate) struct TimeZones {
    /// The zone of this computer.
    local: String,
    names: Vec<&'static str>,
}

/// Changes the setting `name` and returns all of it.
fn change(settings: &mut Map<String, Value>, name: &str, changes: Map<String, Value>) -> Map<String, Value> {
    let mut all = settings.get(name).and_then(Value::as_object).cloned().unwrap_or_default();
    for (key, value) in changes {
        if value.is_null() {
            all.remove(&key);
        } else {
            all.insert(key, value);
        }
    }
    settings.insert(name.into(), Value::Object(all.clone()));
    all
}

impl Session {
    pub(crate) fn change_formats(&self, changes: FormatChanges) -> Result<Formats, String> {
        self.run(move |state| async move {
            let mut formats = None;
            change_editor_settings(&state.storage, |settings| {
                formats = Some(Formats {
                    column_formatters: change(settings, "columnFormatters", changes.columns),
                    custom_column_formatters: change(settings, "customColumnFormatters", changes.templates),
                });
            })
            .await?;
            formats.ok_or_else(|| "The formats were not changed".into())
        })
    }

    pub(crate) fn time_zones(&self) -> Result<TimeZones, String> {
        let local = iana_time_zone::get_timezone().unwrap_or_else(|_| "UTC".into());
        // The names without a region are old ones for the others.
        let names = chrono_tz::TZ_VARIANTS.iter().map(|zone| zone.name());
        let names = names.filter(|name| *name == "UTC" || name.contains('/') && !name.starts_with("US/")).collect();
        Ok(TimeZones { local, names })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_change_leaves_the_other_formats_alone() {
        let map = |value: Value| value.as_object().cloned().unwrap();
        let mut settings =
            map(json!({"pageSize": 50, "columnFormatters": {"a": {"kind": "binary-hex"}, "b": {"kind": "mask"}}}));
        let all =
            change(&mut settings, "columnFormatters", map(json!({"b": null, "c": {"kind": "number"}, "d": null})));
        let want = json!({"a": {"kind": "binary-hex"}, "c": {"kind": "number"}});
        assert_eq!(Value::Object(all), want);
        assert_eq!(Value::Object(settings), json!({"pageSize": 50, "columnFormatters": want}));
        assert_eq!(change(&mut Map::new(), "customColumnFormatters", Map::new()), Map::new());
    }
}
