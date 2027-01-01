//! The events of a MySQL database: what one is made of, and the statement that makes or
//! changes it. It follows `MySqlEventEditor.vue`; the statement comes from the core.

use dbx_core::db::MysqlEventInfo;
use dbx_core::mysql_event_sql::{MysqlEventDefinition, MysqlEventSchedule, alter_event_sql, create_event_sql};
use dbx_core::schema::get_event_info_core;
use serde::{Deserialize, Serialize};

use crate::session::Session;
use crate::tree::ObjectRequest;

/// An event as the form has it. What is not set is empty.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Event {
    name: String,
    /// It runs one time at `execute_at`, and otherwise every `interval`.
    once: bool,
    execute_at: String,
    interval: String,
    unit: String,
    starts: String,
    ends: String,
    /// It stays when it has run for the last time.
    preserve: bool,
    enabled: bool,
    comment: String,
    body: String,
}

#[derive(Deserialize)]
pub(crate) struct EventChange {
    event: Event,
    /// The event is not there yet.
    create: bool,
}

impl From<MysqlEventInfo> for Event {
    fn from(info: MysqlEventInfo) -> Self {
        let is =
            |value: &Option<String>, what: &str| value.as_deref().is_some_and(|value| value.eq_ignore_ascii_case(what));
        let text = Option::<String>::unwrap_or_default;
        Self {
            name: info.name,
            once: info.execute_at.as_deref().is_some_and(|at| !at.is_empty()),
            preserve: is(&info.on_completion, "PRESERVE"),
            enabled: is(&info.status, "ENABLED"),
            execute_at: text(info.execute_at),
            interval: info.interval_value.unwrap_or_else(|| "1".into()),
            unit: info.interval_field.unwrap_or_else(|| "DAY".into()),
            starts: text(info.starts),
            ends: text(info.ends),
            comment: text(info.comment),
            body: text(info.event_definition),
        }
    }
}

pub(crate) fn event_statement(EventChange { event, create }: EventChange) -> Result<String, String> {
    let named = |text: String| Some(text).filter(|text| !text.trim().is_empty());
    let schedule = match event.once {
        true => MysqlEventSchedule::At { execute_at: event.execute_at },
        false => MysqlEventSchedule::Every { interval_value: event.interval, interval_unit: event.unit },
    };
    let definition = MysqlEventDefinition {
        name: event.name,
        schema: None,
        schedule,
        // A time for one run has no start and no end, which the server does not take.
        starts: named(event.starts).filter(|_| !event.once),
        ends: named(event.ends).filter(|_| !event.once),
        on_completion_preserve: Some(event.preserve),
        enabled: Some(event.enabled),
        // One that was there can be taken away.
        comment: if create { named(event.comment) } else { Some(event.comment) },
        body: event.body,
    };
    if create { create_event_sql(&definition) } else { alter_event_sql(&definition) }
}

impl Session {
    pub(crate) fn event(&self, request: ObjectRequest) -> Result<Event, String> {
        self.run(move |state| async move {
            let target = request.target;
            let schema = target.schema.as_deref().unwrap_or(&target.database);
            get_event_info_core(&state, &target.connection_id, &target.database, schema, &request.name)
                .await
                .map(Event::from)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn statement(change: serde_json::Value, create: bool) -> Result<String, String> {
        let mut event = serde_json::json!({
            "name": "nightly", "once": false, "executeAt": "", "interval": "2", "unit": "HOUR", "starts": "", "ends": "",
            "preserve": true, "enabled": true, "comment": "", "body": "DELETE FROM t"
        });
        event.as_object_mut().unwrap().extend(change.as_object().unwrap().clone());
        event_statement(serde_json::from_value(serde_json::json!({ "event": event, "create": create })).unwrap())
    }

    #[test]
    fn an_event_is_made_and_changed() {
        let none = serde_json::json!({});
        let every = "EVENT `nightly` ON SCHEDULE EVERY 2 HOUR ON COMPLETION PRESERVE ENABLE";
        assert_eq!(statement(none.clone(), true).unwrap(), format!("CREATE {every} DO DELETE FROM t"));
        assert_eq!(statement(none, false).unwrap(), format!("ALTER {every} COMMENT '' DO DELETE FROM t"));
        let once =
            serde_json::json!({ "once": true, "executeAt": "2027-02-01 03:00:00", "starts": "2027-01-01 00:00:00" });
        assert!(statement(once, true).unwrap().contains("ON SCHEDULE AT '2027-02-01 03:00:00' ON COMPLETION"));
        assert!(statement(serde_json::json!({ "interval": "0" }), true).is_err());
        assert!(statement(serde_json::json!({ "body": " " }), true).is_err());
    }
}
