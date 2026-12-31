//! The methods of `dbx_viva_call`. A module of the application adds its own here and
//! implements them in a file of its own.

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::value::RawValue;

use crate::query;
use crate::session::Session;

pub(crate) fn dispatch(session: &Session, method: &str, params: &str) -> Result<Box<RawValue>, String> {
    match method {
        "query.run" => with(params, |request| session.query(request)),
        "query.describe" => with(params, |request| session.describe(request)),
        "grid.extract" => with(params, query::extract),
        _ => Err(format!("Unknown DBX method: {method}")),
    }
}

/// Decode the parameters of a method, run it and encode what it returns.
fn with<P: DeserializeOwned, T: Serialize>(
    params: &str,
    operation: impl FnOnce(P) -> Result<T, String>,
) -> Result<Box<RawValue>, String> {
    let params = serde_json::from_str(params).map_err(|error| format!("Invalid parameters: {error}"))?;
    serde_json::value::to_raw_value(&operation(params)?).map_err(|error| error.to_string())
}
