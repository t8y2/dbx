use crate::backend_error::{BackendError, BackendOperationOutcome, ManualTransactionFailureKind, TransactionOutcome};
use serde::{Deserialize, Serialize};

const ERROR_PREFIX: &str = "DBX_MANUAL_TRANSACTION_ERROR:";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Failure {
    kind: ManualTransactionFailureKind,
    outcome: TransactionOutcome,
    detail: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    session_ended: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    operation_outcome: Option<BackendOperationOutcome>,
}

impl Failure {
    pub(super) fn new(
        kind: ManualTransactionFailureKind,
        outcome: TransactionOutcome,
        detail: impl Into<String>,
    ) -> Self {
        Self { kind, outcome, detail: detail.into(), session_ended: false, operation_outcome: None }
    }

    pub(super) fn ended(
        kind: ManualTransactionFailureKind,
        outcome: TransactionOutcome,
        detail: impl Into<String>,
    ) -> Self {
        Self { session_ended: true, ..Self::new(kind, outcome, detail) }
    }

    pub(super) fn encode(&self) -> String {
        format!("{ERROR_PREFIX}{}", serde_json::to_string(self).expect("transaction error serializes"))
    }
}

pub(super) fn begin_failure(
    kind: ManualTransactionFailureKind,
    operation_outcome: BackendOperationOutcome,
    detail: impl Into<String>,
) -> String {
    Failure { operation_outcome: Some(operation_outcome), ..Failure::new(kind, TransactionOutcome::Unknown, detail) }
        .encode()
}

pub(super) fn begin_not_started(kind: ManualTransactionFailureKind, detail: impl Into<String>) -> String {
    begin_failure(kind, BackendOperationOutcome::NotStarted, detail)
}

pub(super) fn legacy_detail(error: String) -> String {
    decode(&error).map_or(error, |failure| failure.detail)
}

fn decode(error: &str) -> Option<Failure> {
    serde_json::from_str(error.strip_prefix(ERROR_PREFIX)?).ok()
}

/// Convert the Core String error to the structured envelope at the application boundary.
pub fn backend_error(error: &str) -> Option<BackendError> {
    let failure = decode(error)?;
    let mut error = BackendError::from_manual_transaction_failure(failure.kind, failure.outcome, &failure.detail);
    if let Some(outcome) = failure.operation_outcome {
        error = error.with_operation_outcome(outcome);
    }
    Some(if failure.session_ended { error.with_transaction_session_ended() } else { error })
}
