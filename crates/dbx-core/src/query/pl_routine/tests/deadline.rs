use super::*;

#[tokio::test]
async fn read_timeout_does_not_cancel_an_unlimited_procedure_or_function() {
    for object_type in ["PROCEDURE", "FUNCTION"] {
        let fixture = Fixture::with_mode("held").await;
        fixture.state.configs.write().await.get_mut("conn").unwrap().query_timeout_secs = 1;
        let access = PlDebugAccess::desktop();
        let state = fixture.state.clone();
        let owner = access.clone();
        let mut request = fixture.request("read-short");
        request.target["objectType"] = json!(object_type);
        let pending = tokio::spawn(async move { execute(state, &owner, request).await });
        fixture.wait_call("pl_routine_execute").await;
        tokio::time::sleep(Duration::from_millis(1100)).await;
        assert!(!pending.is_finished());
        assert_no_deadline_or_cancel(&fixture);

        std::fs::write(fixture.directory.path().join("calls.jsonl.finish"), "ready").unwrap();
        let snapshot = tokio::time::timeout(Duration::from_secs(3), pending).await.unwrap().unwrap().unwrap();
        assert_eq!(snapshot["executionOutcome"], "succeeded");
        assert_no_deadline_or_cancel(&fixture);
        fixture.runtime.kill();
    }
}

#[tokio::test]
async fn write_wait_starts_on_dispatch_and_keeps_original_transaction_until_late_result() {
    let fixture = Fixture::with_mode("held").await;
    {
        let mut configs = fixture.state.configs.write().await;
        let config = configs.get_mut("conn").unwrap();
        config.query_timeout_secs = 0;
        config.write_timeout_secs = 1;
    }
    let access = PlDebugAccess::desktop();
    let request = fixture.manual_request("write-short").await;
    let held = fixture.client.lock().await;
    let state = fixture.state.clone();
    let owner = access.clone();
    let repeated = request.clone();
    let pending = tokio::spawn(async move { execute(state, &owner, request).await });

    tokio::time::sleep(Duration::from_millis(1100)).await;
    assert!(!pending.is_finished());
    assert!(fixture.calls().iter().all(|call| call["method"] != "pl_routine_execute"));
    drop(held);
    fixture.wait_call("pl_routine_execute").await;
    let snapshot = tokio::time::timeout(Duration::from_secs(3), pending).await.unwrap().unwrap().unwrap();
    assert_eq!(snapshot["executionId"], "write-short");
    assert_eq!(snapshot["state"], "running");
    assert_eq!(snapshot["executionOutcome"], "unknown");
    assert_eq!(snapshot["waitExpired"], true);
    assert!(fixture.state.transaction_sessions.read().await["stop-tx"].busy);
    assert!(fixture.client.try_lock().is_err());
    assert_no_deadline_or_cancel(&fixture);
    assert_eq!(execute(fixture.state.clone(), &access, repeated).await.unwrap(), snapshot);

    std::fs::write(fixture.directory.path().join("calls.jsonl.finish"), "ready").unwrap();
    let snapshot = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let snapshot = status(&fixture.state, &access, "conn", "write-short").unwrap();
            if snapshot["state"] == "ended" {
                return snapshot;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(snapshot["executionOutcome"], "succeeded");
    assert_eq!(snapshot["output"], "done");
    assert!(!fixture.state.transaction_sessions.read().await["stop-tx"].busy);
    let Some(PoolKind::Agent(client)) = fixture.state.pool_handle(&fixture.pool_key).await else {
        panic!("original pool was retired")
    };
    assert!(Arc::ptr_eq(&client, &fixture.client));
    assert_no_deadline_or_cancel(&fixture);
    fixture.runtime.kill();
}

fn assert_no_deadline_or_cancel(fixture: &Fixture) {
    let calls = fixture.calls();
    let dispatched = calls.iter().filter(|call| call["method"] == "pl_routine_execute").collect::<Vec<_>>();
    assert_eq!(dispatched.len(), 1);
    assert!(dispatched[0]["params"].get("timeoutSecs").is_none());
    assert_eq!(dispatched[0]["params"]["agentSessionId"], "ordinary-original");
    assert!(!calls.iter().any(|call| matches!(call["method"].as_str(), Some("cancel_session" | "pl_routine_cancel"))));
}
