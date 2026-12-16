use super::*;

#[tokio::test]
async fn released_identities_do_not_exhaust_new_calls_or_allow_business_replay() {
    let fixture = Fixture::new().await;
    let access = PlDebugAccess::desktop();
    let original = fixture.request("original-call");
    execute(fixture.state.clone(), &access, original.clone()).await.unwrap();
    release(&fixture.state, &access, "conn", "original-call").unwrap();
    {
        let mut entries = fixture.state.pl_routine.0.lock().unwrap();
        for index in 0..4096 {
            let mut entry = Entry {
                access: access.clone(),
                scope: PlRoutineCancelScope::from(&original),
                running_task_id: uuid::Uuid::new_v4().to_string(),
                request: json!({}),
                snapshot: json!({"state":"ended","outParams":["released"]}),
                data: vec![json!({"data":"released"})],
                released: false,
                done: Arc::new(Notify::new()),
                completed_at: Some(Instant::now()),
                last_access: Instant::now(),
            };
            entry.release_results();
            entries.insert(key(&access, "conn", &format!("retired-{index}")), entry);
        }
    }
    let next = execute(fixture.state.clone(), &access, fixture.request("next-call")).await;
    let replay = execute(fixture.state.clone(), &access, original).await;
    let call_count = fixture.calls().iter().filter(|call| call["method"] == "pl_routine_execute").count();
    fixture.runtime.kill();
    assert_eq!(next.unwrap()["executionOutcome"], "succeeded");
    assert!(replay.is_err());
    assert_eq!(call_count, 2);
    let entries = fixture.state.pl_routine.0.lock().unwrap();
    assert_eq!(entries.len(), 4098);
    assert_eq!(entries.values().filter(|entry| !entry.released).count(), 1);
}
