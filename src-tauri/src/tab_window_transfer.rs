use std::collections::HashMap;
use std::sync::Mutex;

use tauri::{State, Window};

#[derive(Default)]
pub(crate) struct TabWindowTransferState(Mutex<TransferRegistry>);

#[derive(Default)]
struct TransferRegistry {
    transfers: HashMap<String, Transfer>,
    // Workspace snapshots can outlive the renderer that staged them. Keep the
    // live session owner for every moved tab for this app process.
    transaction_owners: HashMap<String, TransactionOwner>,
}

struct TransactionOwner {
    window: String,
    destroyed: bool,
    transaction: TransactionState,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum TransactionState {
    Idle,
    InFlight,
    Open,
}

struct Transfer {
    source: String,
    intended_target: Option<String>,
    tab_ids: Vec<String>,
    transaction_tab_ids: Vec<String>,
    owner: Option<String>,
    source_finished: bool,
    owner_finished: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", tag = "action")]
pub(crate) enum TransferAction {
    Begin {
        target: Option<String>,
        #[serde(rename = "tabIds", default)]
        tab_ids: Vec<String>,
        #[serde(rename = "transactionTabIds", default)]
        transaction_tab_ids: Vec<String>,
    },
    Claim {
        #[serde(rename = "tabIds")]
        tab_ids: Vec<String>,
    },
    IsClaimed,
    CancelOrResolve,
    Finish,
}

#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RestoredTabOwnership {
    blocked: Vec<String>,
    guarded: Vec<String>,
    in_flight: Vec<String>,
    owned: Vec<String>,
}

fn allowed_window(label: &str) -> bool {
    crate::is_workspace_window_label(label) || label.starts_with("detached-tab-")
}

impl TabWindowTransferState {
    fn apply(&self, transfer_id: String, caller: &str, action: TransferAction) -> bool {
        if !allowed_window(caller) {
            return false;
        }
        let mut registry = self.0.lock().unwrap_or_else(|error| error.into_inner());
        let TransferRegistry { transfers, transaction_owners } = &mut *registry;
        if let TransferAction::Begin { target, tab_ids, transaction_tab_ids } = action {
            if target.as_deref().is_some_and(|target| target == caller || !allowed_window(target)) {
                return false;
            }
            if let Some(transfer) = transfers.get(&transfer_id) {
                return transfer.source == caller
                    && transfer.intended_target == target
                    && transfer.tab_ids == tab_ids
                    && transfer.transaction_tab_ids == transaction_tab_ids;
            }
            if transaction_tab_ids.iter().any(|id| !tab_ids.contains(id))
                || tab_ids.iter().any(|id| {
                    transaction_owners
                        .get(id)
                        .is_some_and(|owner| owner.window != caller || owner.transaction == TransactionState::InFlight)
                        || transfers.values().any(|transfer| transfer.owner.is_none() && transfer.tab_ids.contains(id))
                })
            {
                return false;
            }
            for id in &tab_ids {
                let transaction = transaction_owners
                    .get(id)
                    .map(|owner| owner.transaction)
                    .filter(|state| *state != TransactionState::Idle)
                    .unwrap_or_else(|| {
                        if transaction_tab_ids.contains(id) {
                            TransactionState::Open
                        } else {
                            TransactionState::Idle
                        }
                    });
                transaction_owners
                    .insert(id.clone(), TransactionOwner { window: caller.to_owned(), destroyed: false, transaction });
            }
            transfers.insert(
                transfer_id,
                Transfer {
                    source: caller.to_owned(),
                    intended_target: target,
                    tab_ids,
                    transaction_tab_ids,
                    owner: None,
                    source_finished: false,
                    owner_finished: false,
                },
            );
            return true;
        }
        let Some(transfer) = transfers.get_mut(&transfer_id) else {
            return false;
        };
        match action {
            TransferAction::Begin { .. } => unreachable!(),
            TransferAction::Claim { tab_ids } => {
                let matches_target = transfer
                    .intended_target
                    .as_deref()
                    .map_or_else(|| crate::is_workspace_window_label(caller), |target| target == caller);
                if caller == transfer.source
                    || !matches_target
                    || transfer.owner_finished
                    || transfer.tab_ids != tab_ids
                {
                    return false;
                }
                if let Some(owner) = &transfer.owner {
                    return owner == caller;
                }
                transfer.owner = Some(caller.to_owned());
                for id in &transfer.tab_ids {
                    if let Some(owner) = transaction_owners.get_mut(id) {
                        owner.window = caller.to_owned();
                        owner.destroyed = false;
                    }
                }
                true
            }
            TransferAction::IsClaimed => transfer.source == caller && transfer.owner.is_some(),
            TransferAction::CancelOrResolve => {
                if transfer.source != caller {
                    return false;
                }
                if transfer.owner.is_some() {
                    return true;
                }
                transfers.remove(&transfer_id);
                false
            }
            TransferAction::Finish => {
                if transfer.owner.is_none() {
                    return false;
                }
                if transfer.source == caller {
                    transfer.source_finished = true;
                } else if transfer.owner.as_deref() == Some(caller) {
                    transfer.owner_finished = true;
                } else {
                    return false;
                }
                if transfer.source_finished && transfer.owner_finished {
                    transfers.remove(&transfer_id);
                }
                true
            }
        }
    }

    pub(crate) fn window_destroyed(&self, label: &str) {
        let mut registry = self.0.lock().unwrap_or_else(|error| error.into_inner());
        for owner in registry.transaction_owners.values_mut() {
            owner.destroyed |= owner.window == label;
        }
        registry.transfers.retain(|_, transfer| {
            if transfer.owner.is_none() {
                return transfer.source != label && transfer.intended_target.as_deref() != Some(label);
            }
            transfer.source_finished |= transfer.source == label;
            transfer.owner_finished |= transfer.owner.as_deref() == Some(label);
            // Once granted, a closed target may already have used the session.
            // The source still needs the decision before it removes its tab.
            !(transfer.source_finished && transfer.owner_finished)
        });
    }

    fn restore(&self, caller: &str, tab_ids: Vec<String>, recover_from: Option<&str>) -> RestoredTabOwnership {
        if !allowed_window(caller) {
            return RestoredTabOwnership { blocked: tab_ids, ..Default::default() };
        }
        let mut registry = self.0.lock().unwrap_or_else(|error| error.into_inner());
        let mut result = RestoredTabOwnership::default();
        for id in tab_ids {
            let Some(owner) = registry.transaction_owners.get_mut(&id) else {
                continue;
            };
            if owner.window == caller
                || (caller == "main" && owner.destroyed && recover_from == Some(owner.window.as_str()))
            {
                owner.window = caller.to_owned();
                owner.destroyed = false;
                if owner.transaction != TransactionState::Idle {
                    result.guarded.push(id.clone());
                }
                if owner.transaction == TransactionState::InFlight {
                    result.in_flight.push(id.clone());
                }
                result.owned.push(id);
            } else {
                result.blocked.push(id);
            }
        }
        // A reloaded renderer no longer holds its reservation or staged tabs.
        // Cancel a pending move before that renderer can act on its snapshot.
        registry.transfers.retain(|_, transfer| {
            if transfer.owner.is_some() {
                return true;
            }
            let source_reloaded =
                transfer.source == caller && transfer.tab_ids.iter().any(|id| result.owned.contains(id));
            let target_reloaded = transfer.intended_target.as_deref().is_none_or(|target| target == caller)
                && transfer.tab_ids.iter().any(|id| result.blocked.contains(id));
            !(source_reloaded || target_reloaded)
        });
        result
    }

    fn report_transaction(
        &self,
        caller: &str,
        tab_id: &str,
        transaction: TransactionState,
    ) -> Option<TransactionState> {
        let mut registry = self.0.lock().unwrap_or_else(|error| error.into_inner());
        // While a tab is reserved, the source's snapshot is the latest observation.
        if registry.transfers.values().any(|transfer| {
            transfer.owner.is_none() && transfer.source == caller && transfer.tab_ids.iter().any(|id| id == tab_id)
        }) {
            return None;
        }
        if let Some(owner) = registry.transaction_owners.get_mut(tab_id) {
            if owner.window == caller && !owner.destroyed {
                let previous = owner.transaction;
                owner.transaction = transaction;
                return Some(previous);
            }
            return None;
        }
        // A reservation may have been released before the first native move was registered.
        Some(TransactionState::Idle)
    }
}

#[tauri::command]
pub(crate) fn advance_tab_window_transfer(
    window: Window,
    state: State<'_, TabWindowTransferState>,
    transfer_id: String,
    request: TransferAction,
) -> bool {
    state.apply(transfer_id, window.label(), request)
}

#[tauri::command]
pub(crate) fn restore_tab_window_ownership(
    window: Window,
    state: State<'_, TabWindowTransferState>,
    tab_ids: Vec<String>,
    recover_from: Option<String>,
) -> RestoredTabOwnership {
    state.restore(window.label(), tab_ids, recover_from.as_deref())
}

#[tauri::command]
pub(crate) fn report_tab_window_transaction_state(
    window: Window,
    state: State<'_, TabWindowTransferState>,
    tab_id: String,
    transaction: TransactionState,
) -> Option<TransactionState> {
    state.report_transaction(window.label(), &tab_id, transaction)
}

#[cfg(test)]
mod tests {
    use super::{TabWindowTransferState, TransactionState, TransferAction::*};

    fn offer(target: Option<&str>, transaction_tab_ids: Vec<String>) -> super::TransferAction {
        Begin { target: target.map(str::to_owned), tab_ids: transaction_tab_ids.clone(), transaction_tab_ids }
    }

    fn claim(tab_ids: Vec<String>) -> super::TransferAction {
        Claim { tab_ids }
    }

    #[test]
    fn an_idle_tab_cannot_be_restored_from_its_old_window_after_starting_a_transaction_in_the_new_one() {
        let state = TabWindowTransferState::default();
        let tab_id = "moved-idle-tab";
        let tab_ids = || vec![tab_id.into()];
        let apply = |caller, action| state.apply("move".to_owned(), caller, action);
        assert!(apply(
            "main",
            Begin { target: Some("dbx-tab-target".into()), tab_ids: tab_ids(), transaction_tab_ids: vec![] }
        ));
        assert!(apply("dbx-tab-target", claim(tab_ids())));
        assert!(apply("dbx-tab-target", Finish));
        assert!(apply("main", Finish));
        assert_eq!(
            state.report_transaction("dbx-tab-target", tab_id, TransactionState::InFlight),
            Some(TransactionState::Idle)
        );
        let restored = state.restore("dbx-tab-target", tab_ids(), None);
        assert_eq!(restored.guarded, tab_ids());
        assert_eq!(restored.in_flight, tab_ids());
        assert_eq!(state.restore("main", tab_ids(), None).blocked, tab_ids());
        assert_eq!(state.restore("main", tab_ids(), Some("detached-tab-moved-idle-tab")).blocked, tab_ids());
        assert!(!state.apply(
            "another-move".into(),
            "dbx-tab-target",
            Begin { target: Some("main".into()), tab_ids: tab_ids(), transaction_tab_ids: vec![] }
        ));
    }

    #[test]
    fn source_cancellation_rejects_late_claims() {
        let state = TabWindowTransferState::default();
        let apply = |caller, action| state.apply("move".to_owned(), caller, action);
        assert!(apply("main", offer(Some("dbx-tab-destination"), vec![])));
        assert!(!apply("main", CancelOrResolve));
        assert!(!apply("dbx-tab-destination", claim(vec![])));
    }

    #[test]
    fn confirmed_grant_survives_lost_acknowledgement_and_destination_close() {
        let state = TabWindowTransferState::default();
        let apply = |caller, action| state.apply("move".to_owned(), caller, action);
        assert!(apply("main", offer(Some("dbx-tab-destination"), vec![])));
        assert!(!apply("dbx-tab-unrelated", claim(vec![])));
        assert!(apply("dbx-tab-destination", claim(vec![])));
        assert!(apply("dbx-tab-destination", claim(vec![])));
        assert!(apply("main", CancelOrResolve));
        state.window_destroyed("dbx-tab-destination");
        assert!(apply("main", CancelOrResolve));
        assert!(!apply("dbx-tab-destination", claim(vec![])));
        assert!(apply("main", Finish));
        assert!(state.0.lock().unwrap().transfers.is_empty());
    }

    #[test]
    fn only_one_target_can_claim_a_native_drag() {
        let state = TabWindowTransferState::default();
        let apply = |caller, action| state.apply("drag".to_owned(), caller, action);
        assert!(apply("main", offer(None, vec![])));
        assert!(apply("dbx-tab-first", claim(vec![])));
        assert!(!apply("dbx-tab-second", claim(vec![])));
        assert!(apply("dbx-tab-first", Finish));
        assert!(!apply("dbx-tab-first", claim(vec![])));
        assert!(apply("main", IsClaimed));
        assert!(apply("main", Finish));
        assert!(state.0.lock().unwrap().transfers.is_empty());
    }

    #[test]
    fn reload_refuses_staged_tabs_and_cancels_still_pending_source_moves() {
        let state = TabWindowTransferState::default();
        let tab_ids = || vec!["transaction-tab".into(), "other-tab".into()];
        let offer_group = || Begin {
            target: Some("dbx-tab-target".into()),
            tab_ids: tab_ids(),
            transaction_tab_ids: vec!["transaction-tab".into()],
        };
        let apply = |caller, action| state.apply("move".to_owned(), caller, action);
        assert!(apply("main", offer_group()));
        assert_eq!(state.restore("dbx-tab-target", tab_ids(), None).blocked, tab_ids());
        assert!(!apply("dbx-tab-target", claim(tab_ids())));
        assert!(apply("main", offer_group()));
        let restored = state.restore("main", tab_ids(), None);
        assert_eq!(restored.owned, tab_ids());
        assert_eq!(restored.guarded, vec!["transaction-tab"]);
        assert!(!apply("dbx-tab-target", claim(tab_ids())));
    }

    #[test]
    fn reload_after_claim_refuses_the_source_snapshot_even_after_both_sides_finish() {
        let state = TabWindowTransferState::default();
        let tab_ids = || vec!["transaction-tab".into()];
        let apply = |caller, action| state.apply("move".to_owned(), caller, action);
        assert!(apply("main", offer(Some("dbx-tab-target"), tab_ids())));
        assert!(!apply("dbx-tab-target", claim(vec!["unrelated-tab".into()])));
        assert!(apply("dbx-tab-target", claim(tab_ids())));
        assert!(apply("dbx-tab-target", Finish));
        assert!(apply("main", Finish));
        assert_eq!(state.restore("main", tab_ids(), None).blocked, tab_ids());
        assert_eq!(state.restore("dbx-tab-target", tab_ids(), None).guarded, tab_ids());
    }

    #[test]
    fn legacy_recovery_can_only_take_ownership_from_the_destroyed_detached_window() {
        let state = TabWindowTransferState::default();
        let tab_ids = || vec!["transaction-tab".into()];
        let apply = |caller, action| state.apply("move".to_owned(), caller, action);
        assert!(apply("main", offer(Some("detached-tab-destination"), tab_ids())));
        assert!(apply("detached-tab-destination", claim(tab_ids())));
        assert_eq!(state.restore("main", tab_ids(), Some("detached-tab-destination")).blocked, tab_ids());
        state.window_destroyed("detached-tab-destination");
        assert_eq!(state.restore("main", tab_ids(), Some("detached-tab-destination")).guarded, tab_ids());
        assert_eq!(state.restore("detached-tab-destination", tab_ids(), None).blocked, tab_ids());
    }

    #[test]
    fn a_second_move_after_settlement_updates_ownership_without_guarding_the_new_window() {
        let state = TabWindowTransferState::default();
        let tab_ids = || vec!["transaction-tab".into()];
        assert!(state.apply("first".into(), "main", offer(Some("dbx-tab-target"), tab_ids())));
        assert!(state.apply("first".into(), "dbx-tab-target", claim(tab_ids())));
        assert_eq!(
            state.report_transaction("dbx-tab-target", "transaction-tab", TransactionState::Idle),
            Some(TransactionState::Open)
        );
        assert!(state.apply(
            "second".into(),
            "dbx-tab-target",
            Begin { target: Some("main".into()), tab_ids: tab_ids(), transaction_tab_ids: vec![] }
        ));
        assert!(state.apply("second".into(), "main", claim(tab_ids())));
        let restored = state.restore("main", tab_ids(), None);
        assert!(restored.guarded.is_empty());
        assert!(restored.blocked.is_empty());
        assert_eq!(state.restore("dbx-tab-target", tab_ids(), None).blocked, tab_ids());
    }

    #[test]
    fn only_the_owner_can_end_the_guard_and_the_previous_window_stays_excluded() {
        let state = TabWindowTransferState::default();
        let tab_id = "transaction-tab";
        let tab_ids = || vec![tab_id.into()];
        let apply = |caller, action| state.apply("move".to_owned(), caller, action);
        let offered = serde_json::from_value(serde_json::json!({
            "action": "begin", "target": "dbx-tab-target", "tabIds": [tab_id], "transactionTabIds": [tab_id]
        }))
        .unwrap();
        let claimed = serde_json::from_value(serde_json::json!({"action": "claim", "tabIds": [tab_id]})).unwrap();
        assert!(apply("main", offered));
        assert!(apply("dbx-tab-target", claimed));
        assert!(apply("dbx-tab-target", Finish));
        assert!(apply("main", Finish));
        assert_eq!(state.report_transaction("main", tab_id, TransactionState::Idle), None);
        assert_eq!(state.restore("dbx-tab-target", tab_ids(), None).guarded, tab_ids());
        assert_eq!(
            state.report_transaction("dbx-tab-target", tab_id, TransactionState::Idle),
            Some(TransactionState::Open)
        );
        let restored = state.restore("dbx-tab-target", tab_ids(), None);
        assert_eq!(
            serde_json::to_value(restored).unwrap(),
            serde_json::json!({"blocked": [], "guarded": [], "inFlight": [], "owned": [tab_id]})
        );
        assert_eq!(state.restore("main", tab_ids(), None).blocked, tab_ids());
        state.report_transaction("dbx-tab-target", tab_id, TransactionState::Open);
        assert_eq!(state.restore("dbx-tab-target", tab_ids(), None).guarded, tab_ids());
    }
}
