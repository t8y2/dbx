use std::io::{BufRead, Read, Write};

use mongodb::bson::{self, Bson, Document};
use serde_json::{json, Map, Value};

use super::archive::{self, Frame, MAX_DOCUMENT};

pub(super) fn canonical_document(document: Document) -> Result<Value, String> {
    document
        .into_iter()
        .map(|(key, value)| {
            // Reject literal fields that the JSON or Extended JSON decoder
            // interprets as type wrappers.
            if matches!(
                key.as_str(),
                "$oid"
                    | "$symbol"
                    | "$regularExpression"
                    | "$numberInt"
                    | "$numberLong"
                    | "$numberDouble"
                    | "$numberDecimal"
                    | "$binary"
                    | "$uuid"
                    | "$code"
                    | "$timestamp"
                    | "$date"
                    | "$minKey"
                    | "$maxKey"
                    | "$dbPointer"
                    | "$undefined"
                    | "$serde_json::private::Number"
            ) {
                return Err(format!("Literal field {key} is ambiguous in Extended JSON; use a BSON backup"));
            }
            Ok((key, canonical_value(value)?))
        })
        .collect::<Result<Map<_, _>, _>>()
        .map(Value::Object)
}

fn canonical_value(value: Bson) -> Result<Value, String> {
    match value {
        Bson::Document(document) => canonical_document(document),
        Bson::Array(array) => array.into_iter().map(canonical_value).collect::<Result<Vec<_>, _>>().map(Value::Array),
        Bson::JavaScriptCodeWithScope(script) => {
            Ok(json!({"$code": script.code, "$scope": canonical_document(script.scope)?}))
        }
        // Keep subnormal values wrapped too, and avoid hundreds of leading or
        // trailing zeroes per number for extreme finite exponents.
        Bson::Double(value) if value.is_finite() && value != 0.0 => Ok(json!({"$numberDouble": format!("{value:e}")})),
        value => Ok(value.into_canonical_extjson()),
    }
}

pub(super) fn encode(
    input: &mut dyn Read,
    output: &mut dyn Write,
    check: &mut impl FnMut() -> Result<(), String>,
) -> Result<(), String> {
    loop {
        check()?;
        match archive::read_raw_frame(input)? {
            Frame::End => return Ok(()),
            Frame::Terminator => return Err("Unexpected terminator in collection BSON".into()),
            Frame::Document(bytes) => {
                let document: Document = bson::from_slice(&bytes).map_err(|e| e.to_string())?;
                let value = canonical_document(document)?;
                serde_json::to_writer(&mut *output, &value).map_err(|e| e.to_string())?;
                output.write_all(b"\n").map_err(|e| e.to_string())?;
            }
        }
    }
}

// JSON escaping and canonical type wrappers can expand a single 16 MiB BSON
// document considerably. Bound decoded input before asking the parser to allocate.
const MAX_LINE: usize = 128 * 1024 * 1024;

fn read_line(
    reader: &mut impl BufRead,
    line: &mut Vec<u8>,
    limit: usize,
    check: &mut impl FnMut() -> Result<(), String>,
) -> Result<Option<usize>, String> {
    line.clear();
    loop {
        check()?;
        let chunk = reader.fill_buf().map_err(|e| e.to_string())?;
        if chunk.is_empty() {
            return Ok((!line.is_empty()).then_some(line.len()));
        }
        let newline = chunk.iter().position(|&byte| byte == b'\n');
        let length = newline.unwrap_or(chunk.len());
        if length > limit - line.len() {
            return Err(format!("Extended JSON line exceeds {} MiB", limit / (1024 * 1024)));
        }
        line.extend_from_slice(&chunk[..length]);
        reader.consume(length + usize::from(newline.is_some()));
        if newline.is_some() {
            return Ok(Some(line.len() + 1));
        }
    }
}

fn decode(line: &[u8]) -> Result<Vec<u8>, String> {
    let json = serde_json::from_slice::<serde_json::Value>(line).map_err(|e| e.to_string())?;
    let Bson::Document(document) = Bson::try_from(json).map_err(|e| e.to_string())? else {
        return Err("Expected an Extended JSON object".into());
    };
    let bytes = bson::to_vec(&document).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_DOCUMENT {
        return Err("Decoded BSON document exceeds 16 MiB".into());
    }
    Ok(bytes)
}

pub(super) fn stream(
    reader: &mut impl BufRead,
    mut check: impl FnMut() -> Result<(), String>,
    mut document: impl FnMut(Vec<u8>, usize) -> Result<(), String>,
) -> Result<(), String> {
    let mut line = Vec::new();
    let mut number = 1u64;
    while let Some(bytes) = read_line(reader, &mut line, MAX_LINE, &mut check)? {
        let bson = decode(&line).map_err(|e| format!("Invalid Extended JSON at line {number}: {e}"))?;
        document(bson, bytes)?;
        number += 1;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::BufReader;

    #[test]
    fn streams_crlf_and_unterminated_lines_and_reports_the_bad_record() {
        let input = b"{\"n\":{\"$numberLong\":\"9007199254740993\"}}\r\n{\"s\":\"a\\nb\"}\n[]";
        let mut seen = Vec::new();
        let error = stream(
            &mut BufReader::with_capacity(7, &input[..]),
            || Ok(()),
            |bytes, _| {
                seen.push(bson::from_slice::<bson::Document>(&bytes).unwrap());
                Ok(())
            },
        )
        .unwrap_err();
        assert_eq!(seen, vec![bson::doc! { "n": 9_007_199_254_740_993i64 }, bson::doc! { "s": "a\nb" }]);
        assert!(error.contains("line 3: Expected an Extended JSON object"), "{error}");
        let mut count = 0;
        stream(
            &mut &b"{}"[..],
            || Ok(()),
            |_, bytes| {
                count += bytes;
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(count, 2);
    }

    #[test]
    fn encodes_extreme_finite_doubles_as_compact_canonical_wrappers() {
        let document = bson::doc! { "nested": [f64::from_bits(1), f64::MIN_POSITIVE, f64::MAX, -0.0] };
        let value = canonical_document(document.clone()).unwrap();
        assert_eq!(value["nested"][0]["$numberDouble"], "5e-324");
        assert_eq!(value["nested"][2]["$numberDouble"], "1.7976931348623157e308");
        let decoded = decode(&serde_json::to_vec(&value).unwrap()).unwrap();
        assert_eq!(decoded, bson::to_vec(&document).unwrap());
    }

    #[test]
    fn rejects_literal_wrapper_keys_instead_of_reinterpreting_them() {
        for key in ["$numberLong", "$serde_json::private::Number"] {
            let mut literal = Document::new();
            literal.insert(key, "42");
            let document = bson::doc! { "nested": [literal] };
            let error = canonical_document(document).unwrap_err();
            assert!(error.contains(&format!("Literal field {key} is ambiguous")), "{error}");
        }
    }

    #[test]
    fn bounds_lines_and_checks_cancellation_before_reading_more_chunks() {
        let mut line = Vec::new();
        let mut reader = BufReader::with_capacity(4, &b"123456789\n"[..]);
        assert!(read_line(&mut reader, &mut line, 8, &mut || Ok(())).unwrap_err().contains("exceeds"));
        assert_eq!(line, b"12345678");
        let mut reader = BufReader::with_capacity(4, &b"123456789\n"[..]);
        let mut checks = 0;
        let error = read_line(&mut reader, &mut line, 10, &mut || {
            checks += 1;
            if checks == 2 {
                Err("cancelled".into())
            } else {
                Ok(())
            }
        });
        assert_eq!(error, Err("cancelled".into()));
        assert_eq!(line, b"1234");
    }
}
