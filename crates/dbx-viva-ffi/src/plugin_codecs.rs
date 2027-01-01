//! Plugins that decode values: pluginValueCodec.ts. Only the value the user chose goes to
//! the plugin, and what comes back is shown and nothing else.

use std::time::Duration;

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::session::Session;

const LARGEST: usize = 2 << 20;
const PATIENCE: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Surface {
    Redis,
    Sql,
}

impl Surface {
    /// The kind of capability a plugin declares for it, and the method that decodes.
    fn contract(self) -> (&'static str, &'static str) {
        match self {
            Self::Redis => ("redis-value-codec-v1", "redis/codec/decode"),
            Self::Sql => ("sql-value-codec-v1", "sql/codec/decode"),
        }
    }
}

#[derive(Deserialize)]
pub(crate) struct Encoded {
    surface: Surface,
    plugin: String,
    codec: String,
    /// The value in base64.
    data: String,
    context: Value,
}

#[derive(Debug, PartialEq, Serialize)]
pub(crate) struct Decoded {
    text: String,
    /// The text is JSON.
    json: bool,
}

#[derive(Deserialize)]
struct Answer {
    format: String,
    value: Value,
}

fn read(answer: Value) -> Result<Decoded, String> {
    let answer: Answer = serde_json::from_value(answer).map_err(|_| "Invalid codec response")?;
    let decoded = match (answer.format.as_str(), answer.value) {
        ("text", Value::String(text)) => Decoded { text, json: false },
        ("json", value) => {
            Decoded { text: serde_json::to_string_pretty(&value).map_err(|error| error.to_string())?, json: true }
        }
        ("text", _) => return Err("A text codec must return a string".into()),
        _ => return Err("A codec must return json or text".into()),
    };
    if decoded.text.len() > LARGEST { Err("The result of the codec is too large".into()) } else { Ok(decoded) }
}

impl Session {
    pub(crate) fn decode_value(&self, encoded: Encoded) -> Result<Decoded, String> {
        let bytes = base64::engine::general_purpose::STANDARD.decode(&encoded.data);
        if bytes.map_err(|error| error.to_string())?.len() > LARGEST {
            return Err("The value is too large".into());
        }
        self.run(|state| async move {
            let (kind, method) = encoded.surface.contract();
            let plugin = state.plugins.find_plugin(&encoded.plugin)?;
            let offers = plugin.is_some_and(|plugin| {
                plugin.manifest.capabilities.iter().any(|found| found.kind == kind && found.id == encoded.codec)
            });
            if !offers {
                return Err("The decoder is no longer installed".into());
            }
            let wanted = json!({"codecId": encoded.codec, "rawBase64": encoded.data, "context": encoded.context});
            read(state.plugin_host.invoke(&encoded.plugin, method, wanted, None, Some(PATIENCE)).await?)
        })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{Decoded, read};

    #[test]
    fn a_codec_answers_with_text_or_json() {
        assert_eq!(read(json!({"format": "text", "value": "a"})), Ok(Decoded { text: "a".into(), json: false }));
        assert_eq!(read(json!({"format": "json", "value": [1]})), Ok(Decoded { text: "[\n  1\n]".into(), json: true }));
        for bad in [json!({"format": "html", "value": "a"}), json!({"format": "text", "value": 1}), json!("a")] {
            assert!(read(bad).is_err());
        }
        assert!(read(json!({"format": "text", "value": "a".repeat(3 << 20)})).is_err());
    }
}
