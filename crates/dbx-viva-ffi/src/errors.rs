//! What an agent tells the core about an error is at the end of its message, for the core.
//! The user gets the message without it, as `errorUtils.ts` shows it.

use serde_json::Value;
use serde_json::value::RawValue;

const MARKER: &str = "\nDBX_AGENT_ERROR_DATA:";

/// A message without what is meant for the core, wherever that is in it.
pub(crate) fn readable(message: String) -> String {
    let mut parts = message.split(MARKER);
    let mut text = parts.next().unwrap_or_default().to_string();
    if text.len() == message.len() {
        return message;
    }
    for part in parts {
        let mut data = serde_json::Deserializer::from_str(part).into_iter::<Value>();
        if !matches!(data.next(), Some(Ok(Value::Object(_)))) {
            text += MARKER; // the database has said so itself
            text += part;
            continue;
        }
        let rest = &part[data.byte_offset()..];
        if !rest.trim().is_empty() {
            text += rest;
        }
    }
    text
}

/// The same for the errors in a result. Its data is left alone.
pub(crate) fn readable_result(result: Box<RawValue>) -> Box<RawValue> {
    if !result.get().contains("DBX_AGENT_ERROR_DATA:") {
        return result;
    }
    let Ok(mut value) = serde_json::from_str(result.get()) else { return result };
    clean(&mut value, false);
    serde_json::value::to_raw_value(&value).unwrap_or(result)
}

fn clean(value: &mut Value, error: bool) {
    match value {
        Value::String(text) if error => *text = readable(std::mem::take(text)),
        Value::Array(items) => items.iter_mut().for_each(|item| clean(item, error)),
        Value::Object(fields) => {
            for (name, field) in fields {
                let name = name.to_ascii_lowercase();
                clean(field, ["error", "message", "failure", "detail"].iter().any(|sign| name.contains(sign)));
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DATA: &str = "\nDBX_AGENT_ERROR_DATA:{\"category\":\"sql\",\"note\":\"}{\"}";

    #[test]
    fn a_message_loses_only_what_is_for_the_core() {
        assert_eq!(readable(format!("no table{DATA}\n")), "no table");
        assert_eq!(readable(format!("one{DATA}\nthen two{DATA}")), "one\nthen two");
        for kept in ["no table", "it says\nDBX_AGENT_ERROR_DATA: nothing"] {
            assert_eq!(readable(kept.into()), kept);
        }
    }

    #[test]
    fn data_that_looks_like_an_error_stays() {
        let text = format!("x{DATA}");
        let result = serde_json::json!({ "rows": [[text]], "failures": [{ "error": text }], "error": null });
        let clean = readable_result(serde_json::value::to_raw_value(&result).unwrap());
        let clean: Value = serde_json::from_str(clean.get()).unwrap();
        assert_eq!(clean["rows"][0][0], text);
        assert_eq!(clean["failures"][0]["error"], "x");
    }
}
