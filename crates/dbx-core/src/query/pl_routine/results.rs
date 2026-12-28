use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlRoutineResultPage {
    pub connection_id: String,
    pub execution_id: String,
    pub generation: String,
    pub result_id: String,
    pub offset: usize,
    pub limit: usize,
}

pub fn page(state: &AppState, access: &PlDebugAccess, request: &PlRoutineResultPage) -> Result<Value, String> {
    let mut entries = state.pl_routine.0.lock().unwrap_or_else(|error| error.into_inner());
    entries.expire_results();
    let identity = key(access, &request.connection_id, &request.execution_id);
    if entries.receipt(&identity).is_some_and(|receipt| receipt.connection == request.connection_id) {
        return Err("The original ordinary results were released".into());
    }
    let entry = entries.active.get_mut(&identity).ok_or("The original ordinary execution is not available")?;
    if entry.released {
        return Err("The original ordinary results were released".into());
    }
    entry.last_access = Instant::now();
    let data = entry
        .data
        .iter()
        .find(|item| item["generation"] == request.generation && item["resultId"] == request.result_id)
        .ok_or("Unknown ordinary result identity")?;
    slice(data, request.offset, request.limit)
}

fn slice(data: &Value, offset: usize, limit: usize) -> Result<Value, String> {
    let length = data["length"].as_u64().ok_or("Invalid result length")? as usize;
    if offset > length || limit == 0 || limit > if data["kind"] == "rows" { 1000 } else { 65536 } {
        return Err("Invalid ordinary result page bounds".into());
    }
    let mut end = offset.saturating_add(limit).min(length);
    let mut result = Value::Object(
        data.as_object()
            .ok_or("Missing captured result metadata")?
            .iter()
            .filter(|(name, _)| !matches!(name.as_str(), "rows" | "data"))
            .map(|(name, value)| (name.clone(), value.clone()))
            .collect(),
    );
    if data["kind"] == "rows" {
        let rows = data["rows"].as_array().ok_or("Missing captured cursor rows")?;
        result["rows"] = json!(rows.get(offset..end).ok_or("Captured cursor length is inconsistent")?);
    } else if data["encoding"] == "utf16" {
        let text: Vec<u16> = data["data"].as_str().ok_or("Missing captured text")?.encode_utf16().collect();
        if text.len() != length {
            return Err("Captured text length is inconsistent".into());
        }
        if offset < length && (0xDC00..=0xDFFF).contains(&text[offset]) {
            return Err("Result offset splits a surrogate pair".into());
        }
        if end < length && end > offset && (0xD800..=0xDBFF).contains(&text[end - 1]) {
            end -= 1;
        }
        if end == offset && offset < length {
            return Err("Page limit cannot contain the next surrogate pair".into());
        }
        result["data"] = json!(String::from_utf16(&text[offset..end]).map_err(|error| error.to_string())?);
    } else {
        use base64::Engine;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data["data"].as_str().ok_or("Missing captured bytes")?)
            .map_err(|error| error.to_string())?;
        result["data"] = json!(base64::engine::general_purpose::STANDARD
            .encode(bytes.get(offset..end).ok_or("Captured byte length is inconsistent")?));
    }
    result["offset"] = json!(offset);
    result["nextOffset"] = json!(end);
    result["eof"] = json!(end == length);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn snapshot_pages_preserve_unicode_bytes_and_empty_values() {
        let text = json!({"encoding":"utf16","length":4,"data":"A😀B"});
        assert_eq!(slice(&text, 0, 2).unwrap()["data"], "A");
        assert_eq!(slice(&text, 1, 2).unwrap()["data"], "😀");
        assert!(slice(&text, 2, 2).is_err());
        let empty = json!({"encoding":"utf16","length":0,"data":""});
        assert_eq!(slice(&empty, 0, 1).unwrap()["eof"], true);
        let binary = json!({"encoding":"base64","length":3,"data":"AQID"});
        assert_eq!(slice(&binary, 1, 1).unwrap()["data"], "Ag==");
    }
    #[test]
    fn cursor_pages_only_slice_captured_cells() {
        let rows = json!({"kind":"rows","length":2,"rows":[[{"state":"null"}],[{"state":"value","value":"2"}]]});
        assert_eq!(slice(&rows, 1, 1).unwrap()["rows"], json!([[{"state":"value","value":"2"}]]));
        assert!(slice(&rows, 0, 1001).is_err());
    }
}
