//! Protocol Buffers: a message is decoded with a schema the user picks. It runs as the web
//! client's own code, bundled in js/mq.js.

use serde::{Deserialize, Serialize};

use crate::mongo_script::call_alone_in;

const SOURCE: &str = include_str!("../js/mq.js");

/// The limits are those of the web client, which also gives up after 5 s.
const MOST_SCHEMA: usize = 256 << 10;
const MOST_PAYLOAD: usize = (1usize << 20).div_ceil(3) * 4;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProtobufRequest {
    text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    message_type: Option<String>,
    payload_base64: String,
}

#[derive(Default, Deserialize, Serialize, Debug, PartialEq)]
pub(crate) struct ProtobufPreview {
    /// The messages the schema describes.
    #[serde(default)]
    types: Vec<String>,
    #[serde(default)]
    text: Option<String>,
    /// What is wrong, by the last word of the web client's name for it.
    #[serde(default)]
    error: Option<String>,
}

pub(crate) fn preview(request: ProtobufRequest) -> Result<ProtobufPreview, String> {
    let limit = || ProtobufPreview { error: Some("limit".into()), ..Default::default() };
    if request.text.len() > MOST_SCHEMA || request.payload_base64.len() > MOST_PAYLOAD {
        return Ok(limit());
    }
    let preview: Result<ProtobufPreview, String> = call_alone_in(SOURCE, "mq", "protobuf", &request);
    Ok(match preview {
        Ok(mut preview) => {
            preview.error = preview.error.map(|error| error.trim_start_matches("kafkaProto").to_lowercase());
            preview
        }
        Err(error) if error.contains("did not finish") || error.contains("out of memory") => limit(),
        Err(error) => return Err(error),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
    use sha2::{Digest, Sha256};

    #[test]
    fn the_script_is_made_from_the_sources_as_they_are() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let header: Vec<_> = SOURCE.lines().map_while(|line| line.strip_prefix("// ")).collect();
        let [_, hash, sources @ ..] = header.as_slice() else { panic!("the script has no header") };
        let mut found = Sha256::new();
        for source in sources {
            found.update(std::fs::read(root.join(source)).unwrap());
        }
        let found = format!("sha256 {:x}", found.finalize());
        assert_eq!(*hash, found, "The web client's decoder has changed: run crates/dbx-viva-ffi/js/build-mq.mjs");
    }

    fn read(text: &str, kind: Option<&str>, payload: &str) -> ProtobufPreview {
        let request =
            ProtobufRequest { text: text.into(), message_type: kind.map(Into::into), payload_base64: payload.into() };
        preview(request).unwrap()
    }

    const SCHEMA: &str = r#"syntax = "proto3"; package shop;
        enum State { NEW = 0; PAID = 5; }
        message Order { int32 id = 1; string customer_name = 2; State state = 4; bytes raw = 5; int64 total = 6; }
        message Other { bool gone = 9; }"#;

    #[test]
    fn a_message_is_read_with_its_schema() {
        assert_eq!(read(SCHEMA, None, "CJYB").types, ["shop.Order", "shop.Other"]);
        // id 150, customer_name "testing", state 5, raw 00 ff, total 2^60
        let order = read(SCHEMA, Some("shop.Order"), "CJYBEgd0ZXN0aW5nIAUqAgD/MICAgICAgICAEA==");
        let order: serde_json::Value = serde_json::from_str(&order.text.unwrap()).unwrap();
        assert_eq!(
            order,
            serde_json::json!({"id": 150, "customer_name": "testing", "state": "PAID", "raw": "AP8=", "total": "1152921504606846976"})
        );
    }

    #[test]
    fn text_is_read_as_a_browser_reads_it() {
        let name = |bytes: &[u8]| {
            let mut message = vec![0x12, bytes.len() as u8];
            message.extend(bytes);
            let order = read(SCHEMA, Some("shop.Order"), &BASE64.encode(message));
            order.text.map(|text| serde_json::from_str::<serde_json::Value>(&text).unwrap()["customer_name"].clone())
        };
        let long = "你好, 🌊 ".repeat(9);
        assert_eq!(name(long.as_bytes()).unwrap(), long.as_str());
        // A string of proto3 that is not UTF-8 is an error.
        assert_eq!(name(b"a\xe4\xbd"), None);
    }

    #[test]
    fn what_does_not_fit_is_told() {
        let error = |preview: ProtobufPreview| preview.error.unwrap();
        assert_eq!(error(read("no schema", None, "CJYB")), "invalid");
        assert_eq!(error(read(r#"syntax = "proto3"; import "a.proto"; message A {}"#, None, "CJYB")), "invalid");
        assert_eq!(error(read(SCHEMA, Some("shop.Other"), "CJYB")), "mismatch");
        assert_eq!(error(read(&" ".repeat(MOST_SCHEMA + 1), None, "")), "limit");
    }
}
