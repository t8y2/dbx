use super::*;
fn running_task_id(fixture: &Fixture, access: &PlDebugAccess, execution_id: &str) -> String {
    fixture.state.pl_routine.0.lock().unwrap().active[&key(access, "conn", execution_id)].running_task_id.clone()
}

mod deadline;
mod fixtures;
mod identity_capacity;
use crate::db::agent_driver::{AgentDriverClient, AgentLaunchSpec, AgentRuntimeClient};
use fixtures::Fixture;

#[tokio::test]
async fn expired_results_free_capacity_without_replaying_released_execution_ids() {
    let fixture = Fixture::new().await;
    let access = PlDebugAccess::desktop();
    let original = fixture.request("expired-0");
    execute(fixture.state.clone(), &access, original.clone()).await.unwrap();
    {
        let mut entries = fixture.state.pl_routine.0.lock().unwrap();
        entries.active.get_mut(&key(&access, "conn", "expired-0")).unwrap().completed_at =
            Some(Instant::now() - RESULT_TTL);
        entries.active.get_mut(&key(&access, "conn", "expired-0")).unwrap().last_access = Instant::now() - RESULT_TTL;
        for index in 1..128 {
            entries.active.insert(
                key(&access, "conn", &format!("expired-{index}")),
                Entry {
                    access: access.clone(),
                    scope: PlRoutineCancelScope::from(&original),
                    running_task_id: uuid::Uuid::new_v4().to_string(),
                    request: json!({}),
                    snapshot: json!({"state":"ended","outParams":["retained"]}),
                    data: vec![json!({"data":"retained"})],
                    released: false,
                    done: Arc::new(Notify::new()),
                    completed_at: Some(Instant::now() - RESULT_TTL),
                    last_access: Instant::now() - RESULT_TTL,
                },
            );
        }
    }
    assert_eq!(
        execute(fixture.state.clone(), &access, fixture.request("next-call")).await.unwrap()["executionOutcome"],
        "succeeded"
    );
    assert!(execute(fixture.state.clone(), &access, original).await.is_err());
    let entries = fixture.state.pl_routine.0.lock().unwrap();
    assert_eq!(entries.active.len(), 1);
    let receipts = &entries.receipts[&access.routine_owner_key()];
    assert_eq!(receipts.len(), 128);
    assert!(receipts.values().all(|entry| entry.snapshot.get("outParams").is_none()));
    assert_eq!(fixture.calls().iter().filter(|call| call["method"] == "pl_routine_execute").count(), 2);
    fixture.runtime.kill();
}

#[tokio::test]
async fn logout_releases_only_its_owners_results_and_keeps_execution_tombstones() {
    let fixture = Fixture::new().await;
    let owner = PlDebugAccess::web("logged-out".into()).unwrap();
    let neighbor = PlDebugAccess::web("neighbor".into()).unwrap();
    let request = fixture.request("owner-call");
    execute(fixture.state.clone(), &owner, request.clone()).await.unwrap();
    execute(fixture.state.clone(), &neighbor, fixture.request("neighbor-call")).await.unwrap();
    revoke_web_owner(&fixture.state, "logged-out");
    assert!(execute(fixture.state.clone(), &owner, request).await.is_err());
    let entries = fixture.state.pl_routine.0.lock().unwrap();
    assert!(entries.receipt(&key(&owner, "conn", "owner-call")).is_some());
    assert!(!entries.active[&key(&neighbor, "conn", "neighbor-call")].released);
    assert_eq!(entries.active.len(), 1);
    fixture.runtime.kill();
}

#[tokio::test]
async fn retained_page_status_keeps_old_results_readable_without_another_execution() {
    let fixture = Fixture::new().await;
    let access = PlDebugAccess::desktop();
    execute(fixture.state.clone(), &access, fixture.request("open-page")).await.unwrap();
    let identity = key(&access, "conn", "open-page");
    let previous_access = Instant::now() - Duration::from_secs(60);
    {
        let mut entries = fixture.state.pl_routine.0.lock().unwrap();
        let entry = entries.active.get_mut(&identity).unwrap();
        entry.completed_at = Some(Instant::now() - RESULT_TTL);
        entry.last_access = previous_access;
    }
    assert_eq!(status(&fixture.state, &access, "conn", "open-page").unwrap()["executionOutcome"], "succeeded");
    let entries = fixture.state.pl_routine.0.lock().unwrap();
    assert!(!entries.active[&identity].released);
    assert!(entries.active[&identity].last_access > previous_access);
    assert_eq!(fixture.calls().iter().filter(|call| call["method"] == "pl_routine_execute").count(), 1);
    fixture.runtime.kill();
}

#[tokio::test]
async fn background_execution_cannot_reuse_another_web_owners_unsaved_password_pool() {
    let fixture = Fixture::new().await;
    fixture.state.configs.write().await.get_mut("conn").unwrap().save_password = false;
    fixture.state.session_credentials.record_pool_owner(&fixture.pool_key, "original-owner");
    let access = PlDebugAccess::desktop();
    let snapshot = crate::session_credentials::with_credential_owner(
        Some("other-owner".into()),
        execute(fixture.state.clone(), &access, fixture.request("other-owner-call")),
    )
    .await
    .unwrap();
    assert_eq!(snapshot["executionOutcome"], "not_started");
    assert!(fixture.calls().iter().all(|call| call["method"] != "pl_routine_execute"));
    fixture.runtime.kill();
}

#[tokio::test]
async fn admission_rejections_prove_no_dispatch_without_creating_execution_records() {
    let fixture = Fixture::new().await;
    let access = PlDebugAccess::desktop();
    let mut invalid = fixture.request("invalid-target");
    invalid.target["objectType"] = json!("ANONYMOUS");
    let error = execute(fixture.state.clone(), &access, invalid.clone()).await.unwrap_err();
    assert_eq!(serde_json::to_value(error).unwrap()["operationOutcome"], "not_started");
    assert!(status(&fixture.state, &access, "conn", "invalid-target").is_err());
    {
        let mut entries = fixture.state.pl_routine.0.lock().unwrap();
        for index in 0..128 {
            entries.active.insert(
                key(&access, "conn", &format!("retained-{index}")),
                Entry {
                    access: access.clone(),
                    scope: PlRoutineCancelScope::from(&invalid),
                    running_task_id: uuid::Uuid::new_v4().to_string(),
                    request: Value::Null,
                    snapshot: json!({}),
                    data: vec![],
                    released: false,
                    done: Arc::new(Notify::new()),
                    completed_at: None,
                    last_access: Instant::now(),
                },
            );
        }
    }
    let error = execute(fixture.state.clone(), &access, fixture.request("capacity")).await.unwrap_err();
    assert_eq!(serde_json::to_value(error).unwrap()["operationOutcome"], "not_started");
    assert!(fixture.calls().iter().all(|call| call["method"] != "pl_routine_execute"));
    fixture.runtime.kill();
}

#[tokio::test]
async fn registered_preparation_failures_are_terminal_snapshots_that_can_be_released() {
    let fixture = Fixture::new().await;
    let access = PlDebugAccess::desktop();
    let mut missing_connection = fixture.request("missing-connection");
    missing_connection.connection_id = "missing".into();
    let mut missing_transaction = fixture.request("missing-transaction");
    missing_transaction.txn_session_id = Some("missing".into());
    for request in [missing_connection, missing_transaction, fixture.request("read-only")] {
        if request.execution_id.as_deref() == Some("read-only") {
            fixture.state.configs.write().await.get_mut("conn").unwrap().read_only = true;
        }
        let snapshot = execute(fixture.state.clone(), &access, request.clone()).await.unwrap();
        assert_eq!(snapshot["executionOutcome"], "not_started");
        assert_eq!(snapshot["state"], "ended");
        assert!(snapshot["executionError"].is_string());
        let id = request.execution_id.as_deref().unwrap();
        assert_eq!(status(&fixture.state, &access, &request.connection_id, id).unwrap(), snapshot);
        release(&fixture.state, &access, &request.connection_id, id).unwrap();
    }
    assert!(fixture.calls().iter().all(|call| call["method"] != "pl_routine_execute"));
    fixture.runtime.kill();
}

#[tokio::test]
async fn existing_execution_conflicts_and_dispatch_transport_failures_remain_unknown() {
    let fixture = Fixture::new().await;
    let access = PlDebugAccess::desktop();
    let mut request = fixture.request("original");
    execute(fixture.state.clone(), &access, request.clone()).await.unwrap();
    request.target["objectName"] = json!("OTHER");
    let error = execute(fixture.state.clone(), &access, request).await.unwrap_err();
    assert_eq!(serde_json::to_value(error).unwrap()["operationOutcome"], "unknown");
    assert_eq!(status(&fixture.state, &access, "conn", "original").unwrap()["executionOutcome"], "succeeded");
    fixture.runtime.kill();
    let snapshot = execute(fixture.state.clone(), &access, fixture.request("lost-response")).await.unwrap();
    assert_eq!(snapshot["executionOutcome"], "unknown");
    assert_eq!(snapshot["state"], "unknown");
}

fn manual_cancel_scope() -> PlRoutineCancelScope {
    PlRoutineCancelScope {
        database: "APP".into(),
        client_session_id: "ordinary-tab".into(),
        txn_session_id: Some("stop-tx".into()),
    }
}

#[tokio::test]
async fn matching_cancel_before_execute_is_admitted_without_any_agent_dispatch() {
    let fixture = Fixture::new().await;
    let access = PlDebugAccess::desktop();
    let request = fixture.manual_request("early-stop").await;
    assert!(cancel(&fixture.state, &access, "conn", "early-stop", &PlRoutineCancelScope::from(&request)));
    let reply = execute(fixture.state.clone(), &access, request).await.unwrap();
    assert_eq!(reply["executionOutcome"], "not_started");
    assert!(!fixture.state.transaction_sessions.read().await["stop-tx"].busy);
    assert!(fixture
        .calls()
        .iter()
        .all(|call| call["method"] != "pl_routine_execute" && call["method"] != "pl_routine_cancel"));
    fixture.runtime.kill();
}

#[tokio::test]
async fn early_cancel_cannot_cross_database_workspace_or_transaction() {
    let fixture = Fixture::new().await;
    let access = PlDebugAccess::desktop();
    // Keep the original transaction alive for all three calls. Replacing it
    // drops its cleanup guard and detaches the workload pool during this test.
    let mut request = fixture.manual_request("database").await;
    for (id, field) in [("database", 0), ("workspace", 1), ("transaction", 2)] {
        request.execution_id = Some(id.into());
        let mut foreign = PlRoutineCancelScope::from(&request);
        match field {
            0 => foreign.database = "other".into(),
            1 => foreign.client_session_id = "other".into(),
            _ => foreign.txn_session_id = Some("other".into()),
        }
        assert!(cancel(&fixture.state, &access, "conn", id, &foreign));
        let outcome = execute(fixture.state.clone(), &access, request.clone()).await.unwrap();
        assert_eq!(outcome["executionOutcome"], "succeeded", "{id}: {outcome}");
        assert!(!fixture.state.transaction_sessions.read().await["stop-tx"].busy);
    }
    let calls = fixture.calls();
    assert_eq!(calls.iter().filter(|call| call["method"] == "pl_routine_execute").count(), 3);
    assert!(calls.iter().all(|call| call["method"] != "pl_routine_cancel"));
    fixture.runtime.kill();
}

#[tokio::test]
async fn confirmed_stop_releases_manual_busy_only_after_original_response_and_cleanup() {
    let fixture = Fixture::with_mode("cancelled").await;
    let access = PlDebugAccess::desktop();
    let request = fixture.manual_request("confirmed-stop").await;
    let state = fixture.state.clone();
    let owner = access.clone();
    let pending = tokio::spawn(async move { execute(state, &owner, request).await });
    fixture.wait_call("pl_routine_execute").await;
    let snapshot = tokio::time::timeout(Duration::from_millis(100), async {
        status(&fixture.state, &access, "conn", "confirmed-stop")
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(snapshot["state"], "running");
    assert!(fixture.state.transaction_sessions.read().await["stop-tx"].busy);
    let other = PlDebugAccess::web("another-test-session".into()).unwrap();
    assert!(cancel(&fixture.state, &other, "conn", "confirmed-stop", &manual_cancel_scope()));
    assert!(fixture.state.transaction_sessions.read().await["stop-tx"].busy);
    assert!(!fixture.state.running_queries.cancel("confirmed-stop"));
    assert!(cancel(&fixture.state, &access, "conn", "confirmed-stop", &manual_cancel_scope()));
    let snapshot = pending.await.unwrap().unwrap();
    assert_eq!(snapshot["executionOutcome"], "cancelled");
    assert_eq!(snapshot["state"], "ended");
    assert!(!fixture.state.transaction_sessions.read().await["stop-tx"].busy);
    assert!(
        fixture
            .state
            .running_queries
            .cancel_and_wait(&running_task_id(&fixture, &access, "confirmed-stop"), Duration::from_millis(50))
            .await
            .terminal
    );
    assert!(super::super::execute_in_manual_transaction(
        &fixture.state,
        "stop-tx",
        "SELECT 1 FROM DUAL",
        "APP",
        Some("S"),
        None,
    )
    .await
    .is_ok());
    assert_eq!(fixture.calls().iter().filter(|call| call["method"] == "pl_routine_execute").count(), 1);
    fixture.runtime.kill();
}

#[tokio::test]
async fn preparation_stop_and_release_cannot_dispatch_after_the_original_lock_becomes_ready() {
    let fixture = Fixture::new().await;
    let access = PlDebugAccess::desktop();
    let request = fixture.manual_request("preparation-stop").await;
    let connection = fixture.state.transaction_sessions.read().await["stop-tx"].connection.clone();
    let preparing = connection.lock().await;
    let state = fixture.state.clone();
    let owner = access.clone();
    let retry = request.clone();
    let pending = tokio::spawn(async move { execute(state, &owner, request).await });
    tokio::time::timeout(Duration::from_secs(3), async {
        while status(&fixture.state, &access, "conn", "preparation-stop").is_err() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert!(cancel(&fixture.state, &access, "conn", "preparation-stop", &manual_cancel_scope()));
    release(&fixture.state, &access, "conn", "preparation-stop").unwrap();
    drop(preparing);
    let snapshot = pending.await.unwrap().unwrap();
    assert_eq!(snapshot["state"], "ended");
    assert_eq!(snapshot["executionOutcome"], "not_started");
    assert!(snapshot.get("outParams").is_none());
    assert!(fixture.calls().iter().all(|call| call["method"] != "pl_routine_execute"));
    assert!(execute(fixture.state.clone(), &access, retry).await.is_err());
    release(&fixture.state, &access, "conn", "preparation-stop").unwrap();
    assert!(!fixture.state.transaction_sessions.read().await["stop-tx"].busy);
    fixture.runtime.kill();
}

#[tokio::test]
async fn unconfirmed_session_cancel_keeps_the_result_and_retires_the_original_session() {
    let fixture = Fixture::with_mode("late").await;
    fixture.state.configs.write().await.get_mut("conn").unwrap().query_timeout_secs = 1;
    let access = PlDebugAccess::desktop();
    let request = fixture.manual_request("unconfirmed-stop").await;
    let state = fixture.state.clone();
    let owner = access.clone();
    let pending = tokio::spawn(async move { execute(state, &owner, request).await });
    fixture.wait_call("pl_routine_execute").await;
    cancel(&fixture.state, &access, "conn", "unconfirmed-stop", &manual_cancel_scope());
    let snapshot = pending.await.unwrap().unwrap();
    assert_eq!(snapshot["executionOutcome"], "succeeded");
    assert_eq!(snapshot["state"], "unknown");
    assert_eq!(snapshot["connectionSafety"], "unverified");
    assert_eq!(snapshot["transactionSessionEnded"], true);
    assert!(!fixture.state.transaction_sessions.read().await.contains_key("stop-tx"));
    assert!(snapshot["outParams"].as_array().is_some_and(|values| !values.is_empty()));
    let completion = fixture
        .state
        .running_queries
        .wait_for_completion(&running_task_id(&fixture, &access, "unconfirmed-stop"), Duration::ZERO)
        .await;
    assert!(completion.terminal);
    assert_eq!(completion.database_terminal, Some(false));
    assert!(!fixture.state.running_queries.has(&running_task_id(&fixture, &access, "unconfirmed-stop")));
    assert!(super::super::execute_in_manual_transaction(
        &fixture.state,
        "stop-tx",
        "SELECT 1 FROM DUAL",
        "APP",
        Some("S"),
        None,
    )
    .await
    .is_err());
    assert!(!fixture.calls().iter().any(|call| call["method"] == "execute_query"));
    std::fs::write(fixture.directory.path().join("calls.jsonl.ack"), "ready").unwrap();
    fixture.runtime.kill();
}

#[tokio::test]
async fn pre_dispatch_disconnect_finishes_the_call_without_reusing_the_broken_connection() {
    let fixture = Fixture::with_mode("lookup_disconnect").await;
    let access = PlDebugAccess::desktop();
    let request = fixture.request("lookup");
    let snapshot = execute(fixture.state.clone(), &access, request.clone()).await.unwrap();
    assert_eq!(snapshot["state"], "ended");
    assert_eq!(snapshot["executionOutcome"], "not_started");
    assert_eq!(snapshot["connectionSafety"], "unverified");
    assert!(fixture.state.pool_handle(&fixture.pool_key).await.is_none());
    assert_eq!(status(&fixture.state, &access, "conn", "lookup").unwrap(), snapshot);
    assert_eq!(execute(fixture.state.clone(), &access, request).await.unwrap(), snapshot);
    assert_eq!(fixture.calls().iter().filter(|call| call["method"] == "pl_routine_execute").count(), 1);
    fixture.runtime.kill();
}

#[tokio::test]
async fn pre_dispatch_disconnect_keeps_manual_transaction_uncertainty() {
    let fixture = Fixture::with_mode("lookup_disconnect").await;
    let access = PlDebugAccess::desktop();
    let request = fixture.manual_request("manual-lookup").await;
    let snapshot = execute(fixture.state.clone(), &access, request).await.unwrap();
    assert_eq!(snapshot["state"], "unknown");
    assert_eq!(snapshot["executionOutcome"], "not_started");
    assert_eq!(snapshot["transactionSessionEndReason"], "connection_unverified");
    assert!(!fixture.state.transaction_sessions.read().await.contains_key("stop-tx"));
    fixture.runtime.kill();
}

#[tokio::test]
async fn returned_unknown_resource_status_keeps_results_and_blocks_reusing_the_original_session() {
    let fixture = Fixture::with_mode("resources").await;
    let access = PlDebugAccess::desktop();
    let request = fixture.manual_request("resources-first").await;
    let snapshot = execute(fixture.state.clone(), &access, request.clone()).await.unwrap();
    assert_eq!(snapshot["executionOutcome"], "succeeded");
    assert_eq!(snapshot["state"], "unknown");
    assert_eq!(snapshot["resourcesReleased"], false);
    assert!(snapshot["outParams"].as_array().is_some_and(|values| !values.is_empty()));
    assert_eq!(snapshot["transactionSessionEnded"], true);
    assert!(!fixture.state.transaction_sessions.read().await.contains_key("stop-tx"));
    assert!(!fixture.state.running_queries.has(&running_task_id(&fixture, &access, "resources-first")));
    let completion = fixture
        .state
        .running_queries
        .wait_for_completion(&running_task_id(&fixture, &access, "resources-first"), Duration::ZERO)
        .await;
    assert!(completion.terminal);
    assert_eq!(completion.database_terminal, Some(false));
    assert_eq!(execute(fixture.state.clone(), &access, request.clone()).await.unwrap(), snapshot);
    let mut next = request;
    next.execution_id = Some("resources-next".into());
    assert_eq!(execute(fixture.state.clone(), &access, next).await.unwrap()["executionOutcome"], "not_started");
    assert_eq!(fixture.calls().iter().filter(|call| call["method"] == "pl_routine_execute").count(), 1);
    fixture.runtime.kill();
}

#[tokio::test]
async fn routine_protection_checks_explicit_signature_and_fallback_owners_before_dispatch() {
    let fixture = Fixture::new().await;
    let access = PlDebugAccess::desktop();
    for (id, schema, signature, default_schema, username) in [
        ("explicit", "PROD", "S", "S", "S"),
        ("signature", "S", "PROD", "S", "S"),
        ("default", "", "S", "PROD", "S"),
        ("username", "", "S", "S", "PROD"),
    ] {
        {
            let mut configs = fixture.state.configs.write().await;
            let config = configs.get_mut("conn").unwrap();
            config.production_databases = vec!["PROD".into()];
            config.default_schema = Some(default_schema.into());
            config.username = username.into();
        }
        let mut request = fixture.request(id);
        request.target["schema"] = json!(schema);
        request.target["targetSignature"]["schema"] = json!(signature);
        let snapshot = execute(fixture.state.clone(), &access, request).await.unwrap();
        assert_eq!(snapshot["executionOutcome"], "not_started", "{id}");
        assert!(snapshot["executionError"].as_str().unwrap().contains("requires confirmation"), "{id}");
    }
    assert!(fixture.calls().iter().all(|call| call["method"] != "pl_routine_execute"));

    // An explicit unmarked owner overrides the marked login.
    let normal = execute(fixture.state.clone(), &access, fixture.request("normal")).await.unwrap();
    assert_eq!(normal["executionOutcome"], "succeeded");
    let mut confirmed = fixture.request("confirmed-owner");
    confirmed.target["schema"] = json!("PROD");
    confirmed.production_confirmed = true;
    let snapshot = execute(fixture.state.clone(), &access, confirmed).await.unwrap();
    assert_eq!(snapshot["executionOutcome"], "succeeded");
    assert_eq!(fixture.calls().iter().filter(|call| call["method"] == "pl_routine_execute").count(), 2);
    fixture.runtime.kill();
}

#[tokio::test]
async fn backend_does_not_dispatch_an_unconfirmed_request_when_production_marking_changes() {
    let fixture = Fixture::new().await;
    let access = PlDebugAccess::desktop();
    let held = fixture.client.lock().await;
    let submission = submit(fixture.state.clone(), &access, fixture.request("unconfirmed")).unwrap();
    fixture.state.configs.write().await.get_mut("conn").unwrap().is_production = true;
    drop(held);
    let snapshot = submission.wait().await.unwrap();
    assert_eq!(snapshot["executionOutcome"], "not_started");
    assert!(snapshot["executionError"].as_str().unwrap().contains("requires confirmation"));
    assert!(fixture.calls().iter().all(|call| call["method"] != "pl_routine_execute"));

    let mut confirmed = fixture.request("confirmed");
    confirmed.production_confirmed = true;
    let snapshot = execute(fixture.state.clone(), &access, confirmed).await.unwrap();
    assert_eq!(snapshot["executionOutcome"], "succeeded");
    assert_eq!(fixture.calls().iter().filter(|call| call["method"] == "pl_routine_execute").count(), 1);
    fixture.runtime.kill();
}

#[tokio::test]
async fn only_missing_or_expired_original_transactions_report_an_ended_session() {
    let fixture = Fixture::new().await;
    let access = PlDebugAccess::desktop();
    let request = fixture.manual_request("busy").await;
    {
        let mut sessions = fixture.state.transaction_sessions.write().await;
        let session = sessions.get_mut("stop-tx").unwrap();
        session.last_activity = Instant::now() - session.idle_timeout;
        session.busy = true;
    }
    let snapshot = execute(fixture.state.clone(), &access, request.clone()).await.unwrap();
    assert_eq!(snapshot["executionOutcome"], "not_started");
    assert!(snapshot["executionError"].as_str().unwrap().contains("busy"));
    assert!(snapshot.get("transactionSessionEnded").is_none());

    fixture.state.transaction_sessions.write().await.get_mut("stop-tx").unwrap().busy = false;
    let mut foreign = request.clone();
    foreign.execution_id = Some("foreign".into());
    foreign.client_session_id = "foreign-workspace".into();
    let snapshot = execute(fixture.state.clone(), &access, foreign).await.unwrap();
    assert_eq!(snapshot["executionOutcome"], "not_started");
    assert!(snapshot["executionError"].as_str().unwrap().contains("does not belong"));
    assert!(snapshot.get("transactionSessionEnded").is_none());

    let mut expired = request.clone();
    expired.execution_id = Some("expired".into());
    let inspection = inspect(&fixture.state, expired.clone()).await.unwrap();
    assert_eq!(inspection["transactionSessionEndReason"], "expired_or_closed");
    let snapshot = execute(fixture.state.clone(), &access, expired).await.unwrap();
    assert_eq!(snapshot["executionOutcome"], "not_started");
    assert_eq!(snapshot["transactionSessionEnded"], true);
    assert_eq!(snapshot["transactionSessionEndReason"], "expired_or_closed");
    fixture.state.transaction_sessions.write().await.remove("stop-tx");
    let mut removed = request;
    removed.execution_id = Some("removed".into());
    let snapshot = execute(fixture.state.clone(), &access, removed).await.unwrap();
    assert_eq!(snapshot["executionOutcome"], "not_started");
    assert_eq!(snapshot["transactionSessionEndReason"], "expired_or_closed");
    assert!(fixture.calls().iter().all(|call| call["method"] != "pl_routine_execute"));
    fixture.runtime.kill();
}

#[tokio::test]
async fn production_execute_deduplicates_and_pages_only_owned_captured_results() {
    let fixture = Fixture::new().await;
    let access = PlDebugAccess::web("ordinary-owner".into()).unwrap();
    let request = fixture.request("one-call");
    let inspected = inspect(&fixture.state, request.clone()).await.unwrap();
    assert_eq!(inspected["targetPreview"]["state"], "available");
    let snapshot = execute(fixture.state.clone(), &access, request.clone()).await.unwrap();
    assert_eq!(snapshot["executionOutcome"], "succeeded");
    assert!(snapshot["elapsedMs"].as_u64().is_some());
    assert!(snapshot.get("resultData").is_none());
    assert_eq!(execute(fixture.state.clone(), &access, request.clone()).await.unwrap(), snapshot);
    let page = PlRoutineResultPage {
        connection_id: "conn".into(),
        execution_id: "one-call".into(),
        generation: "g".into(),
        result_id: "r".into(),
        offset: 1,
        limit: 2,
    };
    assert_eq!(result_page(&fixture.state, &access, &page).unwrap()["data"], "😀");
    let foreign = PlDebugAccess::web("foreign".into()).unwrap();
    assert!(status(&fixture.state, &foreign, "conn", "one-call").is_err());
    assert!(result_page(&fixture.state, &foreign, &page).is_err());
    release(&fixture.state, &access, "conn", "one-call").unwrap();
    assert!(result_page(&fixture.state, &access, &page).is_err());
    assert!(execute(fixture.state.clone(), &access, request).await.is_err());
    let calls = fixture.calls();
    assert_eq!(calls.iter().filter(|call| call["method"] == "pl_routine_execute").count(), 1);
    assert!(calls.iter().all(|call| !call["method"].as_str().unwrap().starts_with("pl_debug")));
    fixture.runtime.kill();
}

#[tokio::test]
async fn another_workspace_cannot_use_the_original_manual_transaction() {
    let fixture = Fixture::new().await;
    let mut request = fixture.manual_request("foreign-workspace").await;
    request.client_session_id = "other-workspace".into();
    let result = execute(fixture.state.clone(), &PlDebugAccess::desktop(), request).await.unwrap();
    assert_eq!(result["executionOutcome"], "not_started");
    assert!(!fixture.state.transaction_sessions.read().await["stop-tx"].busy);
    assert!(!fixture.calls().iter().any(|call| call["method"] == "pl_routine_execute"));
    fixture.runtime.kill();
}

#[tokio::test]
async fn begin_workspace_transaction_uses_its_own_agent_session_and_rejects_other_tabs() {
    let fixture = Fixture::new().await;
    fixture.configure_managed_agent();
    let access = PlDebugAccess::desktop();
    let txn_id = super::super::begin_manual_transaction_for_workspace(
        &fixture.state,
        "conn",
        "APP",
        Some("S"),
        None,
        "ordinary-tab",
    )
    .await
    .unwrap();
    let connection = fixture.state.transaction_sessions.read().await[&txn_id].connection.clone();
    let physical_client_id = match &*connection.lock().await {
        TxnConnection::Agent { client_session_id, .. } => client_session_id.clone(),
        _ => panic!("the routine transaction was not pinned to an Agent"),
    };
    assert!(physical_client_id.starts_with("manual-txn-"));
    assert_ne!(txn_id, physical_client_id);

    let held = connection.lock().await;
    tokio::time::timeout(Duration::from_secs(3), async {
        for (execution, other) in [("foreign-tab", "other-tab"), ("physical-id", physical_client_id.as_str())] {
            let mut request = fixture.request(execution);
            request.txn_session_id = Some(txn_id.clone());
            request.client_session_id = other.into();
            assert!(inspect(&fixture.state, request.clone()).await.is_err());
            let response = execute(fixture.state.clone(), &access, request).await.unwrap();
            assert_eq!(response["executionOutcome"], "not_started");
        }
    })
    .await
    .expect("an unrelated workspace must be rejected without locking the original connection");
    assert!(!fixture.state.transaction_sessions.read().await[&txn_id].busy);
    drop(held);
    assert!(fixture
        .calls()
        .iter()
        .all(|call| !matches!(call["method"].as_str(), Some("pl_routine_inspect" | "pl_routine_execute"))));

    let mut original = fixture.request("original-tab");
    original.txn_session_id = Some(txn_id.clone());
    let inspected = inspect(&fixture.state, original.clone()).await.unwrap();
    assert_eq!(inspected["targetPreview"]["state"], "available");
    let result = execute(fixture.state.clone(), &access, original).await.unwrap();
    assert_eq!(result["executionOutcome"], "succeeded");
    assert!(!fixture.state.transaction_sessions.read().await[&txn_id].busy);
    super::super::commit_manual_transaction(&fixture.state, &txn_id).await.unwrap();
    assert!(!fixture.state.transaction_sessions.read().await.contains_key(&txn_id));

    let calls = fixture.calls();
    let methods = ["begin_manual_transaction", "pl_routine_inspect", "pl_routine_execute", "commit_manual_transaction"];
    let relevant = calls
        .iter()
        .filter(|call| call["method"].as_str().is_some_and(|method| methods.contains(&method)))
        .collect::<Vec<_>>();
    assert_eq!(relevant.iter().filter_map(|call| call["method"].as_str()).collect::<Vec<_>>(), methods);
    let actual_agent_session = relevant[0]["params"]["agentSessionId"].as_str().unwrap();
    assert!(relevant.iter().all(|call| call["params"]["agentSessionId"] == actual_agent_session));
    fixture.state.agent_manager.stop_daemons().await;
    fixture.runtime.kill();
}

#[tokio::test]
async fn manual_transaction_uses_original_agent_session_without_transaction_control() {
    let fixture = Fixture::new().await;
    let guard = fixture.state.workload_session_pool_cleanup_guard("conn", Some("APP"), "ordinary-tab").await.unwrap();
    let connection = Arc::new(tokio::sync::Mutex::new(TxnConnection::Agent {
        backup_snapshot: false,
        client: fixture.client.clone(),
        client_session_id: "ordinary-tab".into(),
        database: Some("APP".into()),
        cleanup_guard: guard,
    }));
    fixture.state.transaction_sessions.write().await.insert(
        "original-tx".into(),
        crate::connection::TransactionSession {
            mysql_data_charset: None,
            workspace_client_session_id: Some("ordinary-tab".into()),
            sqlserver: None,
            connection: connection.clone(),
            pool_key: fixture.pool_key.clone(),
            last_activity: Instant::now(),
            keep_alive: Default::default(),
            idle_timeout: Duration::from_secs(1),
            busy: false,
            snapshot_rotation_safe: true,
            connection_id: "conn".into(),
            database: "APP".into(),
            schema: Some("S".into()),
        },
    );
    let mut request = fixture.request("manual-call");
    request.txn_session_id = Some("original-tx".into());
    let result = execute(fixture.state.clone(), &PlDebugAccess::desktop(), request).await.unwrap();
    assert_eq!(result["executionOutcome"], "succeeded");
    let sessions = fixture.state.transaction_sessions.read().await;
    let session = &sessions["original-tx"];
    assert!(Arc::ptr_eq(&session.connection, &connection));
    assert!(!session.busy);
    assert!(!session.snapshot_rotation_safe);
    drop(sessions);
    let calls = fixture.calls();
    assert_eq!(calls.iter().filter(|call| call["method"] == "pl_routine_execute").count(), 1);
    assert!(calls
        .iter()
        .filter(|call| call["method"] != "handshake")
        .all(|call| call["params"]["agentSessionId"] == "ordinary-original"));
    assert!(calls.iter().all(|call| !matches!(
        call["method"].as_str(),
        Some("begin_manual_transaction" | "commit_manual_transaction" | "rollback_manual_transaction")
    )));
    tokio::time::timeout(Duration::from_secs(5), async {
        while fixture.state.transaction_sessions.read().await.contains_key("original-tx") {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("a completed ordinary call must schedule idle rollback for its retained transaction");
    fixture.runtime.kill();
}
